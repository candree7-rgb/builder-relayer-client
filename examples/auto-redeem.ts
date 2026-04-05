import { config as dotenvConfig } from "dotenv";
import { resolve } from "path";
import { RelayClient, RelayerTxType, Transaction } from "../src";
import {
    encodeFunctionData,
    prepareEncodeFunctionData,
    createWalletClient,
    createPublicClient,
    Hex,
    http,
    zeroHash,
    parseAbi,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { polygon } from "viem/chains";
import { BuilderApiKeyCreds, BuilderConfig } from "@polymarket/builder-signing-sdk";
import axios from "axios";

dotenvConfig({ path: resolve(__dirname, "../.env") });

// --- Config ---
const CLOB_API = "https://clob.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
const USDC = "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174";
const CTF = "0x4d97dcd97ec945f40cf65f87097ace5ea0476045";
const NEG_RISK_ADAPTER = "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296";
const DELAY_BETWEEN_REDEEMS_MS = 3000; // 3 seconds between redeems

// --- ABIs ---
const ctfRedeemAbi = parseAbi([
    "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
]);

const nrAdapterRedeemAbi = parseAbi([
    "function redeemPositions(bytes32 conditionId, uint256[] amounts)",
]);

const ctfBalanceAbi = parseAbi([
    "function balanceOf(address owner, uint256 id) view returns (uint256)",
]);

const ctfPrepared = prepareEncodeFunctionData({
    abi: ctfRedeemAbi,
    functionName: "redeemPositions",
});

const nrAdapterPrepared = prepareEncodeFunctionData({
    abi: nrAdapterRedeemAbi,
    functionName: "redeemPositions",
});

// --- Types ---
interface PolymarketPosition {
    asset: string;         // token ID
    conditionId: string;
    size: string;          // position size
    outcome: string;       // "Yes" or "No"
    market: string;        // market slug/question
    negRisk: boolean;
}

interface MarketInfo {
    conditionId: string;
    resolved: boolean;
    negRisk: boolean;
    question: string;
    tokens: { token_id: string; outcome: string }[];
}

// --- Helpers ---
function sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

function createCtfRedeemTxn(conditionId: string): Transaction {
    const calldata = encodeFunctionData({
        ...ctfPrepared,
        args: [USDC, zeroHash, conditionId as Hex, [BigInt(1), BigInt(2)]],
    });
    return { to: CTF, data: calldata, value: "0" };
}

function createNrAdapterRedeemTxn(
    conditionId: string,
    yesAmount: bigint,
    noAmount: bigint,
): Transaction {
    const calldata = encodeFunctionData({
        ...nrAdapterPrepared,
        args: [conditionId as Hex, [yesAmount, noAmount]],
    });
    return { to: NEG_RISK_ADAPTER, data: calldata, value: "0" };
}

/**
 * Fetch user's open positions from the Polymarket CLOB API
 */
async function fetchPositions(proxyAddress: string): Promise<any[]> {
    try {
        // Use the data API to get user positions
        const resp = await axios.get(`${GAMMA_API}/query`, {
            params: {
                query: JSON.stringify({
                    table: "user_positions",
                    where: { user: proxyAddress.toLowerCase() },
                }),
            },
        });
        return resp.data || [];
    } catch (e: any) {
        console.log(`Gamma API query failed, trying CLOB...`);
        // Fallback: try CLOB positions endpoint
        try {
            const resp = await axios.get(`${CLOB_API}/positions`, {
                params: { user: proxyAddress.toLowerCase() },
            });
            return resp.data || [];
        } catch {
            console.error(`Could not fetch positions: ${e.message}`);
            return [];
        }
    }
}

/**
 * Check if a market/condition is resolved
 */
async function isMarketResolved(conditionId: string): Promise<{ resolved: boolean; negRisk: boolean }> {
    try {
        const resp = await axios.get(`${GAMMA_API}/markets`, {
            params: { condition_id: conditionId, closed: true },
        });
        const markets = resp.data || [];
        if (markets.length > 0) {
            return {
                resolved: markets[0].resolved === true || markets[0].end_date_iso != null,
                negRisk: markets[0].neg_risk === true,
            };
        }
    } catch (e: any) {
        console.error(`Could not check market status for ${conditionId}: ${e.message}`);
    }
    return { resolved: false, negRisk: false };
}

/**
 * Get on-chain CTF token balance for a specific token ID
 */
async function getTokenBalance(
    publicClient: any,
    owner: string,
    tokenId: string,
): Promise<bigint> {
    try {
        const balance = await publicClient.readContract({
            address: CTF as Hex,
            abi: ctfBalanceAbi,
            functionName: "balanceOf",
            args: [owner as Hex, BigInt(tokenId)],
        });
        return balance as bigint;
    } catch {
        return BigInt(0);
    }
}

// --- Main ---
async function main() {
    console.log("=== Polymarket Auto-Redeem ===\n");

    // Validate env
    const requiredEnv = ["PK", "RPC_URL", "RELAYER_URL", "CHAIN_ID"];
    for (const key of requiredEnv) {
        if (!process.env[key]) {
            console.error(`Missing env var: ${key}. Check your .env file.`);
            process.exit(1);
        }
    }

    const pk = privateKeyToAccount(process.env.PK as Hex);
    const wallet = createWalletClient({
        account: pk,
        chain: polygon,
        transport: http(process.env.RPC_URL),
    });
    const publicClient = createPublicClient({
        chain: polygon,
        transport: http(process.env.RPC_URL),
    });

    const chainId = parseInt(process.env.CHAIN_ID!);
    const relayerUrl = process.env.RELAYER_URL!;

    // Use builder creds if available
    let builderConfig: BuilderConfig | undefined;
    if (process.env.BUILDER_API_KEY && process.env.BUILDER_SECRET && process.env.BUILDER_PASS_PHRASE) {
        const builderCreds: BuilderApiKeyCreds = {
            key: process.env.BUILDER_API_KEY,
            secret: process.env.BUILDER_SECRET,
            passphrase: process.env.BUILDER_PASS_PHRASE,
        };
        builderConfig = new BuilderConfig({ localBuilderCreds: builderCreds });
    }

    // Initialize client with PROXY type
    const client = new RelayClient(
        relayerUrl,
        chainId,
        wallet,
        builderConfig,
        RelayerTxType.PROXY,
    );

    const signerAddress = pk.address;
    console.log(`Signer: ${signerAddress}`);

    // --- Step 1: Discover redeemable positions ---
    console.log("\nFetching positions...");
    const positions = await fetchPositions(signerAddress);

    if (positions.length === 0) {
        console.log("No positions found. Make sure the address is correct.");
        console.log("You can also manually specify condition IDs below.\n");

        // Manual fallback: specify condition IDs directly
        const manualConditionIds: string[] = [
            // Add your condition IDs here:
            // "0xabc123...",
        ];

        if (manualConditionIds.length === 0) {
            console.log("No manual condition IDs specified either. Exiting.");
            return;
        }

        for (const conditionId of manualConditionIds) {
            console.log(`\nProcessing manual conditionId: ${conditionId}`);
            const { resolved, negRisk } = await isMarketResolved(conditionId);
            if (!resolved) {
                console.log(`  -> Market not resolved yet, skipping.`);
                continue;
            }

            const txn = negRisk
                ? createNrAdapterRedeemTxn(conditionId, BigInt(0), BigInt(0))
                : createCtfRedeemTxn(conditionId);

            try {
                console.log(`  -> Submitting redeem tx...`);
                const resp = await client.execute([txn], `redeem-${conditionId.slice(0, 10)}`);
                const result = await resp.wait();
                console.log(`  -> Redeemed! Hash: ${result?.transactionHash || "pending"}`);
            } catch (e: any) {
                console.error(`  -> Redeem failed: ${e.message}`);
            }

            await sleep(DELAY_BETWEEN_REDEEMS_MS);
        }
        return;
    }

    // Group positions by conditionId
    const conditionMap = new Map<string, any[]>();
    for (const pos of positions) {
        const cid = pos.conditionId || pos.condition_id;
        if (!cid) continue;
        if (!conditionMap.has(cid)) conditionMap.set(cid, []);
        conditionMap.get(cid)!.push(pos);
    }

    console.log(`Found ${positions.length} positions across ${conditionMap.size} markets.\n`);

    let redeemed = 0;
    let skipped = 0;

    for (const [conditionId, posGroup] of conditionMap) {
        const market = posGroup[0].market || posGroup[0].question || conditionId.slice(0, 16);
        console.log(`\nMarket: ${market}`);
        console.log(`  ConditionId: ${conditionId}`);

        // Check if resolved
        const { resolved, negRisk } = await isMarketResolved(conditionId);
        if (!resolved) {
            console.log(`  -> Not resolved yet, skipping.`);
            skipped++;
            continue;
        }

        console.log(`  -> Resolved! NegRisk: ${negRisk}`);

        let txn: Transaction;
        if (negRisk) {
            // For NegRisk, figure out amounts from positions
            let yesAmount = BigInt(0);
            let noAmount = BigInt(0);
            for (const pos of posGroup) {
                const size = BigInt(Math.floor(parseFloat(pos.size || pos.amount || "0") * 1e6));
                const outcome = (pos.outcome || "").toLowerCase();
                if (outcome === "yes" || outcome === "0") {
                    yesAmount = size;
                } else {
                    noAmount = size;
                }
            }
            console.log(`  -> Redeeming NegRisk: yes=${yesAmount}, no=${noAmount}`);
            txn = createNrAdapterRedeemTxn(conditionId, yesAmount, noAmount);
        } else {
            console.log(`  -> Redeeming CTF position...`);
            txn = createCtfRedeemTxn(conditionId);
        }

        try {
            const resp = await client.execute([txn], `auto-redeem-${conditionId.slice(0, 10)}`);
            const result = await resp.wait();
            console.log(`  -> SUCCESS! Tx: ${result?.transactionHash || "pending"}`);
            redeemed++;
        } catch (e: any) {
            console.error(`  -> FAILED: ${e.message}`);
        }

        // Rate limiting
        await sleep(DELAY_BETWEEN_REDEEMS_MS);
    }

    console.log(`\n=== Done! Redeemed: ${redeemed}, Skipped (not resolved): ${skipped} ===`);
}

main().catch(console.error);

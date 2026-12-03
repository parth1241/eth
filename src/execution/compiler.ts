import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import solc from "solc";
import type { Abi, Hex } from "viem";

export interface CompiledContract {
  abi: Abi;
  bytecode: Hex;
}

let cachedReceiver: CompiledContract | undefined;

/**
 * Compiles FlashArbSimulationReceiver.sol in-process with solc.
 * Used strictly for local Anvil fork simulations and ABI verification.
 */
export function compileSimulationReceiver(): CompiledContract {
  if (cachedReceiver) {
    return cachedReceiver;
  }

  const candidatePaths = [
    resolve(__dirname, "../../contracts/FlashArbSimulationReceiver.sol"),
    resolve(process.cwd(), "contracts/FlashArbSimulationReceiver.sol")
  ];
  const contractPath = candidatePaths.find((p) => existsSync(p));
  if (!contractPath) {
    throw new Error("Could not locate contracts/FlashArbSimulationReceiver.sol");
  }
  const source = readFileSync(contractPath, "utf8");

  const input = {
    language: "Solidity",
    sources: {
      "FlashArbSimulationReceiver.sol": {
        content: source
      }
    },
    settings: {
      evmVersion: "cancun",
      optimizer: {
        enabled: true,
        runs: 200
      },
      outputSelection: {
        "*": {
          "*": ["abi", "evm.bytecode.object"]
        }
      }
    }
  };

  const output = JSON.parse(solc.compile(JSON.stringify(input))) as {
    errors?: Array<{ severity: string; formattedMessage: string }>;
    contracts?: Record<
      string,
      Record<
        string,
        {
          abi: Abi;
          evm: { bytecode: { object: string } };
        }
      >
    >;
  };

  const fatalErrors = (output.errors ?? []).filter((e) => e.severity === "error");
  if (fatalErrors.length > 0) {
    throw new Error(
      `Solidity compilation failed:\n${fatalErrors.map((e) => e.formattedMessage).join("\n")}`
    );
  }

  const compiled = output.contracts?.["FlashArbSimulationReceiver.sol"]?.["FlashArbSimulationReceiver"];
  if (!compiled || !compiled.evm.bytecode.object) {
    throw new Error("Compiled FlashArbSimulationReceiver artifact is missing bytecode");
  }

  cachedReceiver = {
    abi: compiled.abi,
    bytecode: `0x${compiled.evm.bytecode.object}` as Hex
  };

  return cachedReceiver;
}

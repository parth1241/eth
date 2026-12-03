import { ethereum } from "./ethereum.js";

export interface SimulationSafetyState {
  simulationOnly: boolean;
  executionEnabled: boolean;
}

/**
 * Enforces mandatory simulation-only safety boundaries and fails closed
 * whenever environment or static configuration contradicts them.
 */
export function assertSimulationSafety(
  env: NodeJS.ProcessEnv = process.env
): SimulationSafetyState {
  const rawSimulationOnly = env.SIMULATION_ONLY?.trim();
  const rawExecutionEnabled = env.EXECUTION_ENABLED?.trim();

  if (!ethereum.simulationOnly || ethereum.executionEnabled) {
    throw new Error(
      "Unsafe static configuration: ethereum.simulationOnly must be true and executionEnabled must be false"
    );
  }

  if (rawSimulationOnly !== undefined && rawSimulationOnly !== "" && rawSimulationOnly !== "true") {
    throw new Error(
      `Unsafe configuration: SIMULATION_ONLY must be "true" (received "${rawSimulationOnly}")`
    );
  }

  if (rawExecutionEnabled !== undefined && rawExecutionEnabled !== "" && rawExecutionEnabled !== "false") {
    throw new Error(
      `Unsafe configuration: EXECUTION_ENABLED must be "false" (received "${rawExecutionEnabled}")`
    );
  }

  return {
    simulationOnly: true,
    executionEnabled: false
  };
}

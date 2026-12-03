import type { Address } from "viem";

export type RouteKind = "cross-dex" | "triangular";

export interface SwapLeg {
  dex: string;
  tokenIn: Address;
  tokenOut: Address;
  poolOrRouteId: string;
  feeTierPpm?: number;
  routerAddress?: Address;
}

export interface CandidateRoute {
  id: string;
  kind: RouteKind;
  legs: readonly SwapLeg[];
  enabled: boolean;
}

/** Structural validation only; not a substitute for executable quotes or fork simulation. */
export function validateRoute(route: CandidateRoute): string[] {
  const errors: string[] = [];
  if (!route.id.trim()) errors.push("route id is required");
  if (!route.enabled) errors.push("route is disabled");
  if (route.legs.length < 2) errors.push("route must contain at least two swap legs");
  for (let i = 0; i < route.legs.length; i++) {
    const leg = route.legs[i]!;
    if (leg.tokenIn.toLowerCase() === leg.tokenOut.toLowerCase()) errors.push(`leg ${i} has identical input and output tokens`);
    if (!leg.dex.trim() || !leg.poolOrRouteId.trim()) errors.push(`leg ${i} is missing DEX or pool identifier`);
    const next = route.legs[i + 1];
    if (next && leg.tokenOut.toLowerCase() !== next.tokenIn.toLowerCase()) errors.push(`leg ${i} output does not match next leg input`);
  }
  if (route.kind === "cross-dex") {
    if (route.legs.length !== 2) {
      errors.push("cross-dex route must contain exactly two legs");
    } else if (route.legs[0]!.tokenIn.toLowerCase() !== route.legs[1]!.tokenOut.toLowerCase()) {
      errors.push("cross-dex route must return to its starting token");
    } else if (route.legs[0]!.poolOrRouteId.toLowerCase() === route.legs[1]!.poolOrRouteId.toLowerCase()) {
      errors.push("cross-dex route cannot reuse the same pool on both legs");
    }
  }
  if (route.kind === "triangular" && route.legs.length !== 3) errors.push("triangular route must contain exactly three legs");
  if (route.kind === "triangular" && route.legs.length === 3 &&
      route.legs[0]!.tokenIn.toLowerCase() !== route.legs[2]!.tokenOut.toLowerCase()) errors.push("triangular route must return to its starting token");
  return errors;
}

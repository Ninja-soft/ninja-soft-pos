// =============================================================================
// _shared/channels/registry.ts (PLT-56 · ADR-255). PURO.
//
// Conectores disponibles por provider. Vacío hasta PLT-57, que suma
// `tiendanube`. Un provider que no está acá hace que el worker deje el trabajo
// en error con espera larga (`provider_not_supported`), nunca que lo dé por
// hecho.
// =============================================================================
import type { ChannelConnector } from "./types.ts";

const CONNECTORS: Readonly<Record<string, ChannelConnector>> = Object.freeze({});

export function connectorFor(provider: string): ChannelConnector | null {
  return Object.prototype.hasOwnProperty.call(CONNECTORS, provider) ? CONNECTORS[provider]! : null;
}

export function registeredProviders(): string[] {
  return Object.keys(CONNECTORS).sort();
}

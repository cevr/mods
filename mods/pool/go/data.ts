// OpenCode Go's data as a pool provider: its name, integrations, windows, login
// and models. The catalog (provider/catalog.ts) joins it with the other
// providers'; nothing here but the domain's shapes may be imported.
import { type Provider, ProviderId, keyOf, MONTH, rolling } from "../provider/domain.ts"

export const PROVIDER: Provider = {
  id: ProviderId.make("go"),
  name: "OpenCode Go",
  integrations: ["opencode-go"],
  login: "key",
  windows: [keyOf(rolling(300)), keyOf(rolling(10_080)), keyOf(MONTH)],
  resets: false,
  models: {
    // A family is a price class, not a maker: Worth learns one rate per family,
    // so no family spans more than 2 times in input price (data.test.ts). A
    // cheap tier (`-flash`, `-plus`, `-code`) is its own class across makers;
    // Hy's versions differ by 6 times, so each is its own.
    family: { pattern: "^(?:(?=(?:deepseek|glm|kimi|minimax|qwen|mimo|step|longcat|hy)[-\\d])[\\w.-]*-(?=(?:flash|plus|code)$)|(?=(?:deepseek|glm|kimi|minimax|qwen|mimo|step|longcat|hy)(?:[-\\d]|$)))(flash|plus|code|hy\\d+|deepseek|glm|kimi|minimax|qwen|mimo|step|longcat|hy)(?=[-\\d]|$)", capital: false },
    prices: {
      "deepseek-v4.1-flash": [0.15, 0, 0.003, 0.6],
      "deepseek-v4-pro": [0.66, 0, 0.022, 1.98],
      "glm-5.3": [1.4, 0, 0.26, 4.4],
      "glm-5.2": [1.4, 0, 0.26, 4.4],
      "glm-5.3-flash": [0.15, 0, 0.03, 0.5],
      "kimi-k3": [3, 3, 0.3, 15],
      "kimi-k3.1-pro": [2, 2, 0.2, 10],
      "kimi-k2.7-code": [0.95, 0, 0.19, 4],
      "minimax-m3": [0.3, 0, 0.06, 1.2],
      "minimax-m3.1-flash": [0.15, 0, 0.015, 0.6],
      "minimax-m2.7": [0.3, 0.375, 0.06, 1.2],
      "qwen3.8-max": [2, 2.5, 0.25, 6],
      "qwen4-max": [1.5, 1.875, 0.075, 4.5],
      "qwen3.8-flash": [0.15, 0.2, 0.016, 0.47],
      "qwen3.7-plus": [0.4, 0.5, 0.04, 1.6],
      "mimo-v2.6-pro": [0.435, 0, 0.003625, 0.87],
      "mimo-v2.6-flash": [0.14, 0, 0.0028, 0.28],
      "step-5-preview": [1, 0, 0.1, 2.7],
      "longcat-2.5": [0.3, 0, 0.006, 1.2],
      hy4: [0.834, 0, 0.042, 2.501],
      hy3: [0.14, 0, 0.035, 0.58],
    },
    kinds: ["input", "cacheRead", "output"],
  },
  admission: { placement: "client", gated: false, silentPeer: "passes" },
  // Go keeps a prompt's cache 30 minutes on the key that wrote it; no request names a lifetime.
  cacheLifeMs: 30 * 60_000,
}

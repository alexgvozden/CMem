// Generated from config/models.json so the hook and test sandbox, which only
// load .ts files, can read it. config/models.json is the source of record (the
// user"s pick at Q9 goes there); regenerate this file when it changes.

export type ModelSettings = {
  /** The model"s endpoints reject temperature, so the body leaves it out. */
  dropTemperature?: boolean
  /** Passed through as OpenRouter"s `reasoning` field. */
  reasoning?: Record<string, unknown>
  [key: string]: unknown
}

export type ModelCandidate = { id: string; family: string; settings: ModelSettings }

export type ModelsConfig = {
  candidates: ModelCandidate[]
  picked: { primary: string; fallback: string }
}

export const MODELS_CONFIG: ModelsConfig = {
  "note": "Classifier candidates for step 1.4's comparison. Settings are merged into the request body after the privacy settings. `dropTemperature` means the model's endpoints reject temperature; keep it out of the body. `reasoning` turns hidden reasoning off or to its minimum (probed 2026-12-06), so the JSON answer fits in max_tokens 300. `picked` is the Q9 default taken overnight 2026-12-06: the model report's recommended primary and fallback.",
  "candidates": [
    {
      "id": "google/gemini-3.5-flash-lite",
      "family": "google",
      "settings": {
        "reasoning": {
          "effort": "minimal"
        },
        "dropTemperature": true
      }
    },
    {
      "id": "qwen/qwen4-35b-a3b",
      "family": "qwen",
      "settings": {
        "reasoning": {
          "enabled": false
        }
      }
    },
    {
      "id": "google/gemini-3.1-flash-lite",
      "family": "google",
      "settings": {
        "reasoning": {
          "effort": "minimal"
        }
      }
    },
    {
      "id": "openai/gpt-oss-20b",
      "family": "openai",
      "settings": {
        "reasoning": {
          "effort": "low"
        }
      }
    },
    {
      "id": "openai/gpt-oss-120b",
      "family": "openai",
      "settings": {
        "reasoning": {
          "effort": "low"
        }
      }
    },
    {
      "id": "deepseek/deepseek-v4.1-flash",
      "family": "deepseek",
      "settings": {
        "reasoning": {
          "enabled": false
        }
      }
    },
    {
      "id": "z-ai/glm-5.3-flash",
      "family": "z-ai",
      "settings": {
        "reasoning": {
          "effort": "minimal"
        }
      }
    },
    {
      "id": "mistralai/ministral-8b-2512",
      "family": "mistral",
      "settings": {}
    },
    {
      "id": "mistralai/mistral-small-2603",
      "family": "mistral",
      "settings": {}
    },
    {
      "id": "upstage/solar-mini-4-5",
      "family": "upstage",
      "settings": {}
    },
    {
      "id": "openai/gpt-6-luna",
      "family": "openai",
      "settings": {
        "dropTemperature": true
      }
    },
    {
      "id": "anthropic/claude-haiku-5.5",
      "family": "anthropic",
      "settings": {
        "reasoning": {
          "enabled": false
        },
        "dropTemperature": true
      }
    },
    {
      "id": "google/gemma-4-26b-a4b-it",
      "family": "google",
      "settings": {}
    }
  ],
  "picked": {
    "primary": "qwen/qwen4-35b-a3b",
    "fallback": "deepseek/deepseek-v4.1-flash"
  }
}

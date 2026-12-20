# Local Model Configuration for REI

> **Goal:** get a local model working with the fewest settings. REI asks for the window, the output
> cap and — when a family needs it — how its reasoning levels map. Sampling comes from the model.

---

## What the wizard writes

For each local model you pick, the wizard proposes one block in `rei.config.json` and shows it
before writing:

```json
{
  "providers": {
    "openai-compat": {
      "models": [
        { "id": "local/Swift-Qwen4-35B-A3B-oQ4e-mtp", "contextWindow": 98304, "maxTokens": 16384 }
      ]
    }
  }
}
```

- `contextWindow`: the window you chose, capped to what the server reported loading. The model
  must be LOADED with at least that window.
- `maxTokens`: the output cap for one reply.
- `thinkingLevelMap`: only for a family whose template knows fewer reasoning levels than REI.
  Qwen3.8 gets one (its template knows only low / medium / xhigh); other families get none.

No sampling, and no `preserveThinking`: both already have the right default.

---

## Where sampling comes from

REI sends no sampling field nobody configured. Each server fills what is left out with the model's
own published values:

| Server | What it applies |
|---|---|
| Splash (`openai-compat`) | the family's published sampling |
| oMLX | the model's `generation_config.json`, or its per-model settings |
| LM Studio | the model's `model.yaml` (hub models carry the publisher's sampling) |
| Ollama | the Modelfile's parameters |
| Cloud APIs | the model's own default |

An LM Studio model downloaded straight from Hugging Face, without a `model.yaml`, may get LM
Studio's own values instead — if it misbehaves, set the sampling in its block.

---

## When a model needs tuning

| Symptom | First thing to try |
|---|---|
| Same tool call repeats 4+ times in one turn | add `frequencyPenalty` (0.3–0.5) to the block |
| Patches fail verify, model retries 3+ times | lower `temperature` in the block |
| Model "thinks" for 2000+ tokens before acting | lower `REI_REASONING_EFFORT_AGENT` |
| Echoes old thoughts into a loop | `"preserveThinking": false` in the block |

Add the fields to that model's block — `temperature`, `topP`, `topK`, `minP`, `presencePenalty`,
`frequencyPenalty`, `repetitionPenalty`, `reasoningEffort`, `preserveThinking`. A field in the block
wins over every env variable, for that model only:

```json
{ "id": "qwen/qwen3.6-35b-a3b", "contextWindow": 65536, "maxTokens": 16384,
  "temperature": 0.6, "frequencyPenalty": 0.5 }
```

The env knobs still work as a global override for every model: `REI_AGENT_TEMPERATURE /
_FREQUENCY_PENALTY / _PRESENCE_PENALTY` (agent mode) and `<PROVIDER>_TEMPERATURE / …` (chat). To go
back to REI's old anti-loop numbers everywhere — agent 0.3 with 0.3 penalties, local chat 0.6 —
set `REI_SAMPLING_DEFAULTS=rei`. See [config-reference.md](config-reference.md).

---

## Starting points for models that loop

Values measured on earlier models when their own sampling looped. Use them only for a model that
needs them; a model whose publisher recommends sampling should start from that recipe.

### Ornith 1.0-35B (MoE, ~3B active)

```
temperature:        0.35   # Code-first MoE; low exploration prevents syntax noise
frequencyPenalty:   0.8    # Strong repetition guard — MoE can loop on token patterns
presencePenalty:    0.6    # Moderate — keeps output diverse without losing coherence
reasoning_effort:   "none" # Ornith was trained with self-scaffolding, not native thinking
```

**Why:** Ornith is a MoE trained with self-scaffolding RL (plan → act → retry). It doesn't need a thinking phase; its training loop already bakes in the planning step. Low temperature keeps tool calls deterministic.

---

### Qwen 3.6-27B (Dense, MLX)

```
temperature:        0.4    # Dense model needs slightly more exploration than MoE
frequencyPenalty:   0.8    # Prevents repeating imports, patterns, common tokens
presencePenalty:    0.6    # Keeps output flowing without re-using recent context
reasoning_effort:   "low"  # If using the -thinking variant; otherwise "none"
```

**Why:** 77.2% SWE-bench score; strong coder but benefits from mild exploration. The `-thinking` variant should use `reasoning_effort: "low"` to avoid excessive internal reasoning that wastes context window.

---

### Qwen 3.6-35B-A3B (MoE, Qwen official)

```
temperature:        0.6    # Qwen team's official recommendation for precise coding
frequencyPenalty:   0.5    # Official docs don't specify; moderate is safe
presencePenalty:    0.0    # Qwen official: presence_penalty=0 for coding/thinking
reasoning_effort:   "low"  # If using -thinking variant; Qwen maps "none"→off, low→on
```

**Why:** Qwen's official documentation recommends `temperature=0.6` and `presence_penalty=0` for coding tasks. The MoE architecture (3B active of 35B) is more robust to higher temperature than a dense model.

---

### Gemma (any variant)

```
temperature:        0.35   # Gemma benefits from deterministic decoding for tool calls
frequencyPenalty:   0.7    # Moderate repetition guard
presencePenalty:    0.5    # Light — Gemma is sensitive to high presence penalty
reasoning_effort:   "none" # Gemma doesn't support native thinking
```

**Why:** Gemma models are sensitive to `presencePenalty > 0.7` (output degrades). Keep it moderate and let `frequencyPenalty` do the loop-breaking work.

---

## Reasoning

### `REI_REASONING_EFFORT_<MODE>`

Per-mode reasoning control. For local models:

```env
REI_REASONING_EFFORT_AGENT=low    # Agent turns: mild thinking, more action
REI_REASONING_EFFORT_ASK=none     # Ask mode: no thinking, direct answer
REI_REASONING_EFFORT_PLANNING=medium  # Planning: deeper reasoning
```

### `REI_PRESERVE_THINKING`

**Default: `true`.** Within one turn, the model gets its own earlier reasoning back on each tool call,
as its chat template expects. Without it, Qwen4 lost its plan every call and never finished a hard
task (0/5 off, 5/5 on). It is never carried across turns.

```env
REI_PRESERVE_THINKING=false   # only for a model that echoes old thoughts into repetition loops
```

Better per model, in `rei.config.json`: `"preserveThinking": false` on that model only. The run_command
loop guard still stops an exact repeated command either way.

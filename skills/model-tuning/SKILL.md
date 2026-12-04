---
name: model-tuning
description: Read a model's official Hugging Face card and report the parameters its makers recommend (sampling, thinking and non-thinking recipes, output length, reasoning levels), each with the card line it comes from. Read-only, nothing is written. Use when asked for a model's official or recommended parameters, or to tune a model from its card.
modes: [agent]
---

# Skill: A model's official parameters, from its card

The job is to read the model's card and report what its makers recommend. Nothing else: do not
read files in the workspace, do not look at the current configuration, do not write anything. The
user applies the values later, in a separate request.

## Output language

Talk to the user in their language. Parameter names, values and quoted card lines stay as they are.

## Steps

1. **The repo.** Only an `org/name` id is a Hugging Face repo; drop a runtime tag such as `@4bit`.
   For a short id or an Ollama tag (`qwen3:8b`), **ask the user for the repo**, never guess one.
2. **The original card.** A quantized repo (GGUF, MLX) usually names its original in
   `cardData.base_model`. Use the original if there is one, else the repo itself. If the repo is
   gated or private (401/403), say so and stop.
   ```bash
   curl -s https://huggingface.co/api/models/<org/name>
   ```
3. **Read the card raw, with curl**, never with a tool that summarizes pages: the numbers must be
   the card's exact text.
   ```bash
   curl -sL https://huggingface.co/<repo>/resolve/main/generation_config.json
   curl -sL https://huggingface.co/<repo>/resolve/main/README.md \
     | grep -n -i -E 'temperature|top_p|top_k|min_p|presence|frequency|repetition|thinking|reasoning|context|max.*(tokens|length)'
   ```
   Then read the full section around each hit (`sed -n '<from>,<to>p'` on the same curl), not only
   the matching line.
4. **Report.** Those commands are all the task needs; once you have read the sections, answer.

## Report format

~~~markdown
## <model id> — official parameters

Card: <URL of the card read>

### <recipe name as the card calls it, e.g. "Thinking mode">

| Parameter | Value | Card line |
|---|---|---|
| temperature | 1.0 | "Thinking Mode: `temperature=1.0`, …" (README l.103) |
| top_p | 0.95 | same line |

### <second recipe, if the card gives one>

…

### Other recommendations

| What | Value | Card line |
|---|---|---|
| Output length | 32,768 tokens | "…" (README l.…) |
| Reasoning levels | `high` (default), `low`, `off` | "…" (README l.…) |
| Native context | 262,144 tokens | "…" (README l.…) |
~~~

## Hard rules

- **Every value is quoted from the card** with its line number, or comes from
  `generation_config.json` (say so). If the card does not mention a parameter, leave it out.
- **Nothing else.** No workspace files, no configuration, no source code, no edits. If the user
  wants the values applied, that is their next request.
- **One model per run.** For several models, finish one, then offer the next.

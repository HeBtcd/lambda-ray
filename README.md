# lambda-ray

Zero-execution static code gate for AI agents and CI. Checks `.ts`/`.js`, `.cpp`, and `.cs` files for hidden side effects (`purity`), risky control flow (`contract`), and dependency issues (`deps`) without running the code.

```bash
npx github:HeBtcd/lambda-ray <file> [profile.json] [--json]
```

- **Gate:** pass a profile JSON to exit `1` on blocked rules; omit it for warnings (`0`). Add `--json` for structured output.
- **Runtimes:** Node (`.ts`/`.js`), `pip install -r src/cpp/requirements.txt` (`.cpp`), .NET SDK (`.cs`).
- **Agent skill:** `skills/lambda-ray/SKILL.md`

# looop web console

Next.js console for the support agent: the conversation (text or voice), the steps the agent takes, and a live trace panel.

```bash
npm run dev -w web      # http://localhost:3000 (from the repo root)
npm test -w web
```

It talks to the API server at `NEXT_PUBLIC_API_URL` (default `http://localhost:8787`), so start `server/` first.

See the [root README](../README.md) for the whole project, the server and the architecture.

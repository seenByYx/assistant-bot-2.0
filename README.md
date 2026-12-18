# EchoPortalBot

Telegram assistant bot on TGCloud serverless (JavaScript, V8 isolate).

Features:
- Private whispers: group reply/tag and inline whispers with recent recipients; only the intended user can open them
- Admin panel, user management, broadcast with persisted jobs, statistics
- Donation options

## Develop

```powershell
npm test
npx tgcloud push     # deploy code (never touches the database)
npx tgcloud migrate  # apply tgcloud/schema.js changes
```

See `AGENTS.md` and `docs/tgcloud-sdk.md`.

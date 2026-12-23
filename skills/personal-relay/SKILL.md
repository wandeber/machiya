---
name: personal-relay
description: Guide a user through Machiya desktop Live updates, provision their own Cloudflare Worker and SQLite Durable Object when authorized, pair the desktop, check delivery or diagnose Microsoft notification subscriptions.
---

# Personal relay

Use the main desktop window's **Live updates** screen. Preserve the active profile. Treat deployment, successful pairing, and each account subscription as distinct results.

1. Check for an existing Worker. If one is configured, prefer **Test connection** or **Connect & test**. Reuse it for every compatible source. A match between the WebSocket signal and the HTTP test receipt proves the connection. A provider event requires a separate check.
2. Explain that this publishes a public webhook in the user's Cloudflare account. No Machiya servers receive the data. Microsoft sends metadata to the Worker. The desktop reads content directly and holds the Microsoft credentials. Workers Free has limits. Never enroll the user in a paid service.
3. For guided deployment, use **Deploy here**. Have the user enter their own account ID and a short-lived account-specific Workers Scripts edit token directly in the app. Never request tokens in chat or retrieve them from another client. The app creates the Worker and tests delivery. The user can revoke that API token after setup.
4. For agent-assisted or terminal setup, select **Use Terminal → Prepare local files**. This creates a private directory for this installation, with a unique Worker name and pairing key. Do not copy or print secret files. Never execute arbitrary text extracted from the UI. Check the directory and generated Worker name and use only the expected files and the pinned Wrangler version shown by the app. Check that the selected Cloudflare account matches the user's intended account before publishing.
5. For a requested deployment using an existing authorized Wrangler session or scoped environment, run the following in the prepared directory. The first command checks the bundle locally. The second publishes the Worker and pairing secret to the selected account. Use only the first for a rehearsal. If login is required, the user can run `npx --yes wrangler@4.173.1 login` to authorize Wrangler in the browser. Do not initiate interactive login or activate windows during a background-only task.

```sh
npx --yes wrangler@4.173.1 deploy --secrets-file relay.secret.json --dry-run
npx --yes wrangler@4.173.1 deploy --secrets-file relay.secret.json
```

6. Stop if Wrangler targets the wrong account, requests a plan upgrade, or would replace unrelated resources. Paste the resulting HTTPS workers.dev URL into the same setup screen. Choose **Connect & test**. On a new deployment, allow time for DNS propagation before retrying. Do not deploy again just to recover connectivity.
7. Enable only requested accounts. Calendar needs explicit **Allow live updates** consent during Microsoft sign-in. Direct Telegram sessions do not use the Worker. Local Mail, local Outlook, Mac calendars and Teams MCP sources keep their existing refresh schedule. For a real provider check, observe a permitted incoming change, its timestamp and the corresponding room update without exposing message content. Do not send messages or edit calendars for testing.
8. To disconnect, turn off the sources, wait for subscription cleanup, then disconnect. Resetting setup discards the local key. Removing the Worker from Cloudflare is a separate destructive operation.

Report the deployment state, last successful round trip, enabled sources, and any pending user authorization without secrets or private account details.

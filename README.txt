AI Portal - quick local version (no Supabase, no npm install)

1) Install Node.js LTS (18 or newer) from nodejs.org
2) Open this folder in VS Code
3) Terminal ->  node server.js
4) Open http://localhost:3000
   Login:  HRnq@gmail.com  /  1234567

Before sending a message: in n8n open the HR workflow and click "Listen for test event"
(the /webhook-test/ URL accepts ONE message per click).
For permanent use: activate the workflow and change the URL in server.js to /webhook/agent-HR.

The Webhook node must be POST and must return the answer in a field named
output, text, response, message, reply or answer.

Add users / change webhooks: edit USERS and WEBHOOKS at the top of server.js.
If a reply fails, the exact n8n answer is printed in the VS Code terminal.

ATTACHMENTS (files and images)
Use the paperclip next to the message box (or paste an image). Up to 5 files, 8 MB in total.
- Without files: n8n receives JSON, exactly as before.
- With files: n8n receives multipart/form-data. The text fields are the same (message, conversationId,
  userId, agent...), plus attachmentsCount, and the files arrive as BINARY fields file0, file1, ...
  In n8n the Webhook node exposes them under "Binary"; connect them to your AI Agent / extract nodes.

USERS (no code editing needed)
Users live in users.json. Add one with:
  node add-user.js <email> <password> <agent> "Full Name" "Department" ["personal n8n webhook"]
  agent: finance | hr | cs | master
Examples:
  node add-user.js ali@company.com "Pass#2026" finance "Ali" "Finance"
  node add-user.js proj2@company.com "abc12345" hr "Project 2" "HR" "https://thabit-nq.app.n8n.cloud/webhook/project2"
Passwords added this way are stored hashed. No server restart is needed.
The shared webhook per agent is set at the top of server.js (WEBHOOKS) or by environment variables.
A "webhook" on a user overrides it for that user only.

HOSTING ONLINE (example: Render.com, free)
1) Put this folder in a PRIVATE GitHub repository.
2) Render -> New -> Web Service -> pick the repo.  Build Command: (empty)   Start Command: node server.js
3) Environment variables on Render:
     N8N_HR_WEBHOOK=https://YOUR-N8N/webhook/agent-HR      <- the PRODUCTION url (workflow must be Active), not /webhook-test/
     N8N_FINANCE_WEBHOOK, N8N_CUSTOMER_WEBHOOK, N8N_MASTER_WEBHOOK  (for the other agents)
     USERS_JSON=<paste the whole content of users.json>      (optional: keeps accounts out of GitHub)
4) Render gives you a link like https://xxxx.onrender.com : send it to the employees.
Notes: sessions are kept in memory, so a restart/redeploy logs everyone out. Chat history is stored in each person's browser.
After 8 wrong passwords an address is blocked for 10 minutes.

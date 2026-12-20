// Add or update a user WITHOUT touching server.js.
//   node add-user.js <email> <password> <agent> ["Full Name"] ["Department"] ["https://personal-n8n-webhook"]
// agent: finance | hr | cs | master   (the user is always routed to this agent)
// The last argument is optional: a personal n8n webhook just for this user/project.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const [email, password, agent, name, department, webhook] = process.argv.slice(2);
if (!email || !password || !agent) {
  console.log('Usage: node add-user.js <email> <password> <agent> ["Full Name"] ["Department"] ["webhook-url"]');
  process.exit(1);
}
const file = path.join(__dirname, "users.json");
let users = {};
try { users = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}

const salt = crypto.randomBytes(16).toString("hex");
const hash = crypto.scryptSync(password, salt, 32).toString("hex");
users[email.trim().toLowerCase()] = {
  name: name || email,
  agent,
  department: department || "",
  passwordHash: `scrypt$${salt}$${hash}`, // the password itself is not stored
  ...(webhook ? { webhook } : {}),
};
fs.writeFileSync(file, JSON.stringify(users, null, 2));
console.log(`Saved ${email} -> agent "${agent}"${webhook ? " with a personal webhook" : ""}. No restart needed.`);

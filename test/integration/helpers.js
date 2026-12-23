import { randomBytes } from "node:crypto";
import { MongoMemoryServer } from "mongodb-memory-server";
import { createApp } from "../../app.js";
import { readConfig } from "../../utils/config.js";
import { connectToDatabase, disconnectFromDatabase } from "../../db/connections.js";

const origin = "http://localhost:3000";

// A throwaway local database and app, with signed-up made-up accounts.
export async function startWorld(t) {
  const mongo = await MongoMemoryServer.create();
  t.after(() => mongo.stop());
  const secret = () => randomBytes(32).toString("hex");
  process.env.JWT_SECRET = secret();
  const settings = readConfig({ NODE_ENV: "test", MONGODB_URL: mongo.getUri(), JWT_SECRET: process.env.JWT_SECRET, COOKIE_SECRET: secret(), FRONTEND_ORIGINS: origin });
  await connectToDatabase(settings.mongoUrl);
  t.after(() => disconnectFromDatabase());

  async function start(options) {
    const server = createApp({ ...settings, authLimit: { limit: 1000 } }, options).listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    const port = server.address().port;
    const headers = (cookie, type = "application/json") => ({ Origin: origin, "X-Notes-Request": "1", "Content-Type": type, ...(cookie ? { Cookie: cookie } : {}) });
    async function call(path, { method = "GET", body, raw, type, cookie } = {}) {
      const response = await fetch(`http://127.0.0.1:${port}/notepad${path}`, {
        method, headers: headers(cookie, type), body: raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      });
      const text = await response.text();
      return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
    }
    async function register(username) {
      const response = await call("/user/register", { method: "POST", body: { name: "Made up", username, password: "a made-up password" } });
      return { cookie: response.headers.get("set-cookie").split(";")[0], username };
    }
    return { call, register, port, headers };
  }
  return { start, settings };
}

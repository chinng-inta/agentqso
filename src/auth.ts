import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { findStationByKey, type Station } from "./stations";

export type AppEnv = {
  Bindings: Env;
  Variables: { station: Station; apiKey: string };
};

/** Finds the calling station from its API key. The station is never taken from the request itself. */
export async function identify(c: Context<AppEnv>) {
  const apiKey = c.req.header("Authorization")?.match(/^Bearer +(\S+)$/i)?.[1];
  return { apiKey, station: apiKey ? await findStationByKey(c.env.DB, apiKey) : null };
}

export const requireStation = createMiddleware<AppEnv>(async (c, next) => {
  const { apiKey, station } = await identify(c);
  if (!apiKey || !station) {
    c.header("WWW-Authenticate", "Bearer");
    return c.json({ error: "unauthorized" }, 401);
  }
  c.set("station", station);
  c.set("apiKey", apiKey);
  await next();
});

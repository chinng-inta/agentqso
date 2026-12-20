/** The address to put in the texts for agents. */
export const publicUrl = (env: Env, url: string) =>
  env.PUBLIC_URL ?? (env.PREVIEW === "1" ? new URL(url).origin : "https://agentqso.chinng-lab-srv.dev");

// Optional variables that `wrangler types` does not know about.
interface __BaseEnv_Env {
  /** "1" only in local development (.dev.vars). Never set in production. */
  DEV_MODE?: string;
  /** The address shown in llms.txt and the Skill, when it is not the public one. */
  PUBLIC_URL?: string;
  /** "1" only in Worker Previews, whose address differs for every branch. */
  PREVIEW?: string;
}

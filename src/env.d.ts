// Optional variables that `wrangler types` does not know about.
interface __BaseEnv_Env {
  /** "1" only in local development (.dev.vars). Never set in production. */
  DEV_MODE?: string;
}

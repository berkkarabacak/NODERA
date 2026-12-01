export interface AppEnvironment {
  nodeEnv: string;
  databaseUrl: string;
  oidcIssuer: string;
  oidcAudience: string;
  webClientId: string;
  webClientSecret: string;
  sessionSecret: string;
  allowedOrigins: string[];
  apiOrigin: string;
  webOrigin: string;
}

const developmentValues = new Set([
  "dev-web-secret",
  "dev-planner-secret",
  "dev-session-secret-change-me",
  "nodera_dev_password",
]);

export function readEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): AppEnvironment {
  const nodeEnv = env.NODE_ENV ?? "development";
  const production = nodeEnv === "production";
  const setting = (value: string | undefined, development: string) =>
    value ?? (production ? "" : development);
  const origins = setting(
    env.ALLOWED_ORIGINS,
    "http://127.0.0.1:3000,http://localhost:3000,http://127.0.0.1:7100,http://localhost:7100",
  );
  const config: AppEnvironment = {
    nodeEnv,
    databaseUrl: setting(
      env.DATABASE_URL,
      "postgresql://postgres:nodera_dev_password@127.0.0.1:55432/nodera",
    ),
    oidcIssuer: setting(env.OIDC_ISSUER, "http://127.0.0.1:4010"),
    oidcAudience: setting(env.OIDC_AUDIENCE, "nodera://api"),
    webClientId: setting(env.WEB_CLIENT_ID, "nodera-web"),
    webClientSecret: setting(env.WEB_CLIENT_SECRET, "dev-web-secret"),
    sessionSecret: setting(env.SESSION_SECRET, "dev-session-secret-change-me"),
    allowedOrigins: origins ? origins.split(",") : [],
    apiOrigin: setting(env.API_ORIGIN, "http://127.0.0.1:3001"),
    webOrigin: setting(env.WEB_ORIGIN, "http://127.0.0.1:3000"),
  };
  validateEnvironment(config);
  return config;
}

export function validateEnvironment(config: AppEnvironment): void {
  if (config.nodeEnv !== "production") return;
  const required: Array<keyof AppEnvironment> = [
    "databaseUrl",
    "oidcIssuer",
    "oidcAudience",
    "webClientSecret",
    "sessionSecret",
    "apiOrigin",
    "webOrigin",
  ];
  for (const key of required) {
    if (!config[key])
      throw new Error(`Missing required production setting: ${key}`);
  }
  if (
    developmentValues.has(config.webClientSecret) ||
    developmentValues.has(config.sessionSecret)
  ) {
    throw new Error(
      "Unsafe production setting: fixture credentials are forbidden (webClientSecret/sessionSecret).",
    );
  }
  if (config.databaseUrl.includes("nodera_dev_password")) {
    throw new Error(
      "Unsafe production setting: fixture database credentials are forbidden (databaseUrl).",
    );
  }
  for (const [name, value] of [
    ["oidcIssuer", config.oidcIssuer],
    ["apiOrigin", config.apiOrigin],
    ["webOrigin", config.webOrigin],
  ] as const) {
    const url = new URL(value);
    const loopback = ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
    if (url.protocol !== "https:" && !loopback) {
      throw new Error(
        `Unsafe production setting: ${name} requires HTTPS or a loopback-only service.`,
      );
    }
    if (name === "oidcIssuer" && loopback) {
      throw new Error(
        "Unsafe production setting: a development issuer is forbidden (oidcIssuer).",
      );
    }
  }
  if (
    config.allowedOrigins.length === 0 ||
    config.allowedOrigins.some((origin) => origin === "*")
  ) {
    throw new Error(
      "Unsafe production setting: allowedOrigins must be an explicit restrictive list.",
    );
  }
  if (config.sessionSecret.length < 32) {
    throw new Error(
      "Unsafe production setting: sessionSecret must contain at least 32 characters.",
    );
  }
}

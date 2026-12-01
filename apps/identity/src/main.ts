import express from "express";
import Provider from "oidc-provider";

if (process.env.NODE_ENV === "production") {
  throw new Error(
    "The fixture identity service is development/test only and cannot start in production.",
  );
}

const issuer = process.env.OIDC_ISSUER ?? "http://127.0.0.1:4010";
const port = Number(new URL(issuer).port || 4010);
const accounts: Record<string, string> = {
  mira: "Mira Chen",
  viewer: "Vera Viewer",
  outsider: "Olivia Outsider",
  "owner-b": "Blake Owner",
};
const sharedClient = {
  redirect_uris: [],
  response_types: [],
  token_endpoint_auth_method: "client_secret_basic",
  scope: "work:read work:write",
};
const provider = new Provider(issuer, {
  clients: [
    {
      client_id: "nodera-web",
      client_secret: process.env.WEB_CLIENT_SECRET ?? "dev-web-secret",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      redirect_uris: [
        "http://127.0.0.1:3000/auth/callback",
        "http://localhost:3000/auth/callback",
        "http://127.0.0.1:7100/auth/callback",
        "http://localhost:7100/auth/callback",
      ],
      scope: "openid profile",
      token_endpoint_auth_method: "client_secret_basic",
    },
    {
      ...sharedClient,
      client_id: "planner",
      client_secret: "dev-planner-secret",
      grant_types: ["client_credentials"],
    },
    {
      ...sharedClient,
      client_id: "revoked",
      client_secret: "dev-revoked-secret",
      grant_types: ["client_credentials"],
    },
    {
      ...sharedClient,
      client_id: "outsider-agent",
      client_secret: "dev-outsider-secret",
      grant_types: ["client_credentials"],
    },
    {
      ...sharedClient,
      client_id: "planner-short",
      client_secret: "dev-short-secret",
      grant_types: ["client_credentials"],
    },
  ],
  pkce: { required: () => true },
  scopes: ["openid", "profile", "work:read", "work:write"],
  claims: { profile: ["name", "preferred_username"] },
  features: {
    devInteractions: { enabled: false },
    clientCredentials: { enabled: true },
    resourceIndicators: {
      enabled: true,
      defaultResource: (ctx: any, client: any) =>
        client.clientId === "nodera-web" ? undefined : "nodera://api",
      getResourceServerInfo: (ctx: any, resource: string, client: any) => {
        if (!["nodera://api", "nodera://wrong"].includes(resource))
          throw new Error("Unknown resource indicator");
        return {
          scope: "work:read work:write",
          audience: resource,
          accessTokenTTL: client.clientId === "planner-short" ? 1 : 3600,
          accessTokenFormat: "jwt",
          jwt: { sign: { alg: "RS256" } },
        };
      },
    },
  },
  interactions: {
    url: (ctx: any, interaction: any) => `/interaction/${interaction.uid}`,
  },
  findAccount: async (ctx: any, id: string) => {
    if (!accounts[id]) return undefined;
    return {
      accountId: id,
      claims: async () => ({
        sub: id,
        name: accounts[id],
        preferred_username: id,
      }),
    };
  },
  ttl: { AccessToken: 3600, IdToken: 3600, Session: 28_800 },
});

const app = express();
app.use(express.urlencoded({ extended: false, limit: "16kb" }));
app.get("/health/live", (_req, res) =>
  res.json({ status: "ok", service: "nodera-identity" }),
);
app.get("/interaction/:uid", async (req, res, next) => {
  try {
    const details = await provider.interactionDetails(req, res);
    const login = details.prompt.name === "login";
    res.type("html")
      .send(`<!doctype html><html><head><title>Nodera local identity</title><style>
      body{font-family:system-ui;background:#f5f7fb;color:#172334;display:grid;place-items:center;min-height:100vh;margin:0}
      main{background:white;padding:36px;border:1px solid #dce2ea;border-radius:14px;width:420px;box-shadow:0 16px 40px #18233412}
      h1{font-size:24px}p{color:#5d6878;line-height:1.5}label{display:block;font-weight:650;margin:22px 0 8px}select{width:100%;padding:12px;font:inherit}
      button{margin-top:24px;background:#2563c7;color:white;border:0;border-radius:7px;padding:12px 18px;font:inherit;font-weight:650;width:100%}
      small{display:block;margin-top:20px;color:#738094}</style></head><body><main>
      <h1>${login ? "Sign in to Nodera" : "Authorize Nodera"}</h1>
      <p>${login ? "Choose a provisioned local identity. This issuer is for development and acceptance tests only." : "Allow Nodera to read your basic profile?"}</p>
      <form method="post" action="/interaction/${details.uid}/${login ? "login" : "consent"}">
      ${login ? '<label for="login">Local identity</label><select id="login" name="login"><option value="mira">Mira Chen — workspace owner</option><option value="viewer">Vera Viewer — read only</option><option value="outsider">Olivia Outsider — unrelated tenant</option><option value="owner-b">Blake Owner — other workspace</option></select>' : ""}
      <button type="submit">${login ? "Sign in" : "Allow"}</button></form><small>OIDC authorization code with PKCE · synthetic identities</small></main></body></html>`);
  } catch (error) {
    next(error);
  }
});
app.post("/interaction/:uid/login", async (req, res, next) => {
  try {
    if (!accounts[req.body.login]) throw new Error("Unknown local identity");
    await provider.interactionFinished(
      req,
      res,
      { login: { accountId: req.body.login } },
      { mergeWithLastSubmission: false },
    );
  } catch (error) {
    next(error);
  }
});
app.post("/interaction/:uid/consent", async (req, res, next) => {
  try {
    const { prompt, grantId, session, params } =
      await provider.interactionDetails(req, res);
    if (prompt.name !== "consent") throw new Error("Consent is not required");
    const grant = grantId
      ? await provider.Grant.find(grantId)
      : new provider.Grant({
          accountId: session.accountId,
          clientId: params.client_id,
        });
    if (prompt.details.missingOIDCScope)
      grant.addOIDCScope(prompt.details.missingOIDCScope.join(" "));
    if (prompt.details.missingOIDCClaims)
      grant.addOIDCClaims(prompt.details.missingOIDCClaims);
    if (prompt.details.missingResourceScopes) {
      for (const [indicator, scope] of Object.entries(
        prompt.details.missingResourceScopes,
      )) {
        grant.addResourceScope(indicator, (scope as string[]).join(" "));
      }
    }
    await provider.interactionFinished(
      req,
      res,
      { consent: { grantId: await grant.save() } },
      { mergeWithLastSubmission: true },
    );
  } catch (error) {
    next(error);
  }
});
app.use(provider.callback());
const bindHost = process.env.OIDC_BIND_HOST ?? "127.0.0.1";
const server = app.listen(port, bindHost, () =>
  console.log(`Nodera local OIDC issuer listening at ${issuer}`),
);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => process.exit(0)));
}

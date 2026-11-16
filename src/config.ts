function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  }
  return value;
}

const graphBase = (process.env.GRAPH_BASE_URL || "https://graph.facebook.com").replace(/\/$/, "");
const graphVersion = process.env.GRAPH_API_VERSION;

export const config = {
  port: Number(process.env.PORT || 3000),
  databaseUrl: required("DATABASE_URL"),
  verifyToken: required("WA_VERIFY_TOKEN"),
  appSecret: required("WA_APP_SECRET"),
  accessToken: process.env.WA_ACCESS_TOKEN || "",
  graphUrl: graphVersion ? `${graphBase}/${graphVersion}` : graphBase,
  mediaDir: process.env.MEDIA_DIR || "./data/media",
  transcribe: {
    baseUrl: (process.env.TRANSCRIBE_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, ""),
    apiKey: process.env.TRANSCRIBE_API_KEY || "",
    model: process.env.TRANSCRIBE_MODEL || "whisper-1",
  },
};

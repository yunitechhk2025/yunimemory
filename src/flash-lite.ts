export const flashLite = "gemini-3.5-flash-lite";
export const googleBase = "https://generativelanguage.googleapis.com/v1beta/openai";
export const flashLiteRate = {
  model:flashLite, billing:"tokens" as const, inputPerMillionUsd:0.30, outputPerMillionUsd:2.50,
  source:"https://aistudio.google.com/docs/pricing#gemini-3.5-flash-lite",
};

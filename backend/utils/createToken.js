import jwt from "jsonwebtoken";

// Single source of truth for how long a session lasts. The JWT expiry and
// the cookie maxAge both derive from it - previously the cookie expired
// after 1 day but the JWT stayed valid for 3, so a copied token outlived
// the session the user thought they had.
export const SESSION_TTL_SECONDS = 24 * 60 * 60; // 1 day

export const createToken = (id) => {
  if (!process.env.TOKEN_KEY) {
    throw new Error("TOKEN_KEY environment variable is not set");
  }
  return jwt.sign({ id }, process.env.TOKEN_KEY, { expiresIn: SESSION_TTL_SECONDS });
};

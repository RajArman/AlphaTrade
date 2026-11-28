import axios from "axios";
import { API_BASE_URL } from "./config";

// Session handling for the dashboard in one place (it used to be
// copy-pasted into every component).
//
// How a user arrives here logged in: the marketing site logs in, then
// redirects to the dashboard with `?code=<one-time code>`. The code is NOT
// a session - it's single-use and expires in 60s. We redeem it at
// POST /auth/exchange for the session token, then strip it from the URL.
// (Previously the JWT itself travelled in the URL, ending up in browser
// history and server logs.)
const TOKEN_KEY = "token";

export const getToken = () => localStorage.getItem(TOKEN_KEY);

export const clearToken = () => localStorage.removeItem(TOKEN_KEY);

export const getAuthConfig = () => ({
  withCredentials: true,
  headers: { Authorization: `Bearer ${getToken()}` },
});

// Memoized: Home (to verify the session) and GeneralContext (before its
// first data fetch) both await this, and React StrictMode runs effects
// twice in development. One shared promise means the single-use code is
// redeemed exactly once and nobody fetches before the token is stored.
let redemption = null;

export const redeemLoginCodeFromUrl = () => {
  redemption ??= redeem();
  return redemption;
};

const redeem = async () => {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code");
  if (!code) return;

  // Remove the code from the address bar/history first - it's single-use
  // either way, but there's no reason to leave it visible.
  window.history.replaceState({}, document.title, window.location.pathname);

  const { data } = await axios.post(`${API_BASE_URL}/auth/exchange`, { code }, { withCredentials: true });
  localStorage.setItem(TOKEN_KEY, data.token);
};

// One key per order *attempt*: the Buy/Sell window creates it when it
// opens, so a double click or a retried request can't execute twice.
export const newIdempotencyKey = () =>
  window.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;

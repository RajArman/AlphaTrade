import { useState, createContext, useEffect, useMemo } from "react";
import axios from "axios";
import { io } from "socket.io-client";

import BuyActionWindow from "./BuyActionWindow";
import SellActionWindow from "./SellActionWindow";
import { API_BASE_URL, SOCKET_URL } from "../config";
import { getAuthConfig, redeemLoginCodeFromUrl } from "../auth";

const GeneralContext = createContext({
  openBuyWindow: () => {},
  closeBuyWindow: () => {},
  openSellWindow: () => {},
  closeSellWindow: () => {},
  refreshCount: 0,
  triggerRefresh: () => {},
  user: null,
  holdings: [],
  orders: [],
  balance: 0,
  summary: null,
  isInitialLoading: true,
  hasError: false,
  livePrices: {},
  priceSource: "connecting",
});

export const GeneralContextProvider = (props) => {
  const [isBuyWindowOpen, setIsBuyWindowOpen] = useState(false);
  const [isSellWindowOpen, setIsSellWindowOpen] = useState(false);
  const [selectedStockUID, setSelectedStockUID] = useState("");
  const [refreshCount, setRefreshCount] = useState(0);

  const [user, setUser] = useState(null);
  const [holdings, setHoldings] = useState([]);
  const [orders, setOrders] = useState([]);
  const [balance, setBalance] = useState(0);
  const [summary, setSummary] = useState(null);
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [livePrices, setLivePrices] = useState({});
  // "socket" (Socket.IO stream), "polling" (GET /prices fallback) or
  // "connecting" before the first price arrives.
  const [priceSource, setPriceSource] = useState("connecting");

  const handleOpenBuyWindow = (uid) => {
    setIsBuyWindowOpen(true);
    setSelectedStockUID(uid);
  };

  const handleCloseBuyWindow = () => {
    setIsBuyWindowOpen(false);
    setSelectedStockUID("");
  };

  const handleOpenSellWindow = (uid) => {
    setSelectedStockUID(uid);
    setIsSellWindowOpen(true);
  };

  const handleCloseSellWindow = () => {
    setIsSellWindowOpen(false);
    setSelectedStockUID("");
  };

  const fetchAllData = async () => {
    try {
      // Wait for a pending ?code= login handoff (shared promise, see auth.js).
      await redeemLoginCodeFromUrl();
      const authConfig = getAuthConfig();

      const [userRes, holdingsRes, ordersRes, summaryRes] =
        await Promise.all([
          axios.get(`${API_BASE_URL}/auth/me`, authConfig),
          axios.get(`${API_BASE_URL}/allHoldings`, authConfig),
          axios.get(`${API_BASE_URL}/allOrders`, authConfig),
          axios.get(`${API_BASE_URL}/dashboardSummary`, authConfig),
        ]);

      if (userRes.data.success) {
        setUser(userRes.data.user);
      }

      setHoldings(holdingsRes.data);
      setOrders(ordersRes.data);

      if (summaryRes.data.success) {
        setBalance(summaryRes.data.availableMargin);
        setSummary(summaryRes.data);
      }

      setHasError(false);
    } catch (err) {
      console.error("Error fetching data in Context:", err);
      setHasError(true);
    } finally {
      setIsInitialLoading(false);
    }
  };

  useEffect(() => {
    fetchAllData();
  }, [refreshCount]);

  // Real-time prices: Socket.IO first, polling as the fallback.
  //
  // One shared socket for the whole dashboard. On a persistent backend
  // (local dev) it pushes a snapshot every 3s. On the Vercel serverless
  // deployment a WebSocket can't stay open, so when the socket fails we
  // poll GET /prices every 3s instead - same prices (both come from the
  // backend's deterministic price engine), same cadence. If the socket
  // later connects, polling stops.
  useEffect(() => {
    let latestTick = -1;
    let pollTimer = null;
    let stopped = false;

    // Snapshots can arrive out of order (a slow poll response landing
    // after a socket push) - only ever apply a newer tick.
    const applySnapshot = (snapshot, source) => {
      if (!snapshot?.prices || snapshot.tick < latestTick) return;
      latestTick = snapshot.tick;
      setPriceSource(source);
      setLivePrices((prev) => {
        const next = { ...prev };
        snapshot.prices.forEach(({ symbol, price }) => {
          next[symbol] = price;
        });
        return next;
      });
    };

    const poll = async () => {
      try {
        const { data } = await axios.get(`${API_BASE_URL}/prices`);
        if (!stopped) applySnapshot(data, "polling");
      } catch (err) {
        console.error("Price polling failed:", err.message);
      }
    };

    const startPolling = () => {
      if (pollTimer || stopped) return;
      poll();
      pollTimer = setInterval(poll, 3000);
    };

    const stopPolling = () => {
      clearInterval(pollTimer);
      pollTimer = null;
    };

    const socket = io(SOCKET_URL);

    socket.on("connect", stopPolling);
    socket.on("priceUpdate", (snapshot) => applySnapshot(snapshot, "socket"));

    // Reconnection stays automatic (useful for local dev restarts), but
    // the log is deduped so a dead connection doesn't flood the console.
    let lastLoggedSocketError = null;
    socket.on("connect_error", (err) => {
      startPolling();
      if (lastLoggedSocketError !== err.message) {
        console.error("Price stream unavailable, using polling:", err.message);
        lastLoggedSocketError = err.message;
      }
    });

    return () => {
      stopped = true;
      stopPolling();
      socket.disconnect();
    };
  }, []);

  // Holdings come from the API valued at fetch time; re-value them with
  // every live tick so P&L moves with the market between refreshes.
  const liveHoldings = useMemo(
    () =>
      holdings.map((holding) =>
        livePrices[holding.name] !== undefined
          ? { ...holding, price: livePrices[holding.name] }
          : holding
      ),
    [holdings, livePrices]
  );

  const triggerRefresh = () => {
    setRefreshCount((prev) => prev + 1);
  };

  return (
    <GeneralContext.Provider
      value={{
        openBuyWindow: handleOpenBuyWindow,
        closeBuyWindow: handleCloseBuyWindow,
        openSellWindow: handleOpenSellWindow,
        closeSellWindow: handleCloseSellWindow,
        refreshCount,
        triggerRefresh,
        user,
        holdings: liveHoldings,
        orders,
        balance,
        summary,
        isInitialLoading,
        hasError,
        livePrices,
        priceSource,
      }}
    >
      {props.children}
      {isBuyWindowOpen && <BuyActionWindow uid={selectedStockUID} />}
      {isSellWindowOpen && <SellActionWindow uid={selectedStockUID} />}
    </GeneralContext.Provider>
  );
};

export default GeneralContext;
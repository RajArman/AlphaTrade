import { useState, useContext } from "react";
import { Link } from "react-router-dom";

import axios from "axios";

import GeneralContext from "./GeneralContext";
import { API_BASE_URL } from "../config";
import { getAuthConfig, newIdempotencyKey } from "../auth";

import "./BuyActionWindow.css";

const BuyActionWindow = ({ uid }) => {
  const { closeBuyWindow, triggerRefresh, livePrices } = useContext(GeneralContext);

  const [stockQuantity, setStockQuantity] = useState(1); // no of stock
  // Seeded once from the live simulated price when this window mounts (it's
  // conditionally rendered, so a fresh instance is created each time it
  // opens) - later Socket.IO ticks never overwrite it, so manual edits stick.
  const [stockPrice, setStockPrice] = useState(() => livePrices[uid] ?? 0);
  const [errorMessage, setErrorMessage] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  // One key per window opening: if the request is retried or the button
  // double-clicked, the server executes this order at most once.
  const [idempotencyKey] = useState(newIdempotencyKey);

 const handleBuyClick = async () => {
  const qty = Number(stockQuantity);
  const price = Number(stockPrice);

  if (!Number.isFinite(qty) || qty <= 0) {
    setErrorMessage("Quantity must be a positive number");
    return;
  }

  if (!Number.isFinite(price) || price <= 0) {
    setErrorMessage("Price must be a positive number");
    return;
  }

  setErrorMessage("");
  setIsSubmitting(true);

  try {
    const authConfig = getAuthConfig();

    await axios.post(
      `${API_BASE_URL}/newOrder`,
      {
        name: uid,
        qty,
        price,
        mode: "BUY",
      },
      {
        ...authConfig,
        headers: { ...authConfig.headers, "Idempotency-Key": idempotencyKey },
      }
    );

    triggerRefresh();
    closeBuyWindow();
  } catch (error) {
    console.error("Error in buy:", error);
    // 409 = the market moved more than 2% from the price shown. The
    // server sends the current price; put it in the box so the user can
    // review it and resubmit.
    if (error.response?.status === 409 && error.response.data?.price) {
      setStockPrice(error.response.data.price);
    }
    setErrorMessage(
      error.response?.data?.message || "Failed to place order. Please try again."
    );
  } finally {
    setIsSubmitting(false);
  }
};

  const handleCancelClick = () => {
    closeBuyWindow();
  };

  // Honest order value from the form's own qty/price state - this project
  // has no margin/leverage trading, so this replaces the old static fake
  // "Margin required" text rather than inventing a real margin calculation.
  const orderValueQty = Number(stockQuantity);
  const orderValuePrice = Number(stockPrice);
  const orderValue =
    Number.isFinite(orderValueQty) && Number.isFinite(orderValuePrice)
      ? orderValueQty * orderValuePrice
      : 0;

  return (
    <div className="container" id="buy-window" draggable="true">
      <div className="regular-order">
        <div className="inputs">
          <fieldset>
            <legend>Qty.</legend>
            <input
              type="number"
              name="qty"
              id="qty"
              onChange={(e) => setStockQuantity(e.target.value)}
              value={stockQuantity}
            />
          </fieldset>
          <fieldset>
            <legend>Price</legend>
            <input
              type="number"
              name="price"
              id="price"
              step="0.05"
              onChange={(e) => setStockPrice(e.target.value)}
              value={stockPrice}
            />
          </fieldset>
        </div>

        {errorMessage && (
          <p style={{ color: "#e53935", fontSize: "0.8rem", margin: "0 0 8px" }}>
            {errorMessage}
          </p>
        )}
      </div>

      <div className="buttons">
        <span>Order value: ₹{orderValue.toFixed(2)}</span>
        <div>
          <button
            className="btn btn-blue"
            onClick={handleBuyClick}
            disabled={isSubmitting}
          >
            {isSubmitting ? "Buying..." : "Buy"}
          </button>
          <Link to="" className="btn btn-grey" onClick={handleCancelClick}>
            Cancel
          </Link>
        </div>
      </div>
    </div>
  );
};

export default BuyActionWindow;

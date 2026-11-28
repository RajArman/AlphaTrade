import { useEffect, useState } from "react";
import axios from "axios";
import Dashboard from "./Dashboard";
import TopBar from "./TopBar";
import Loading from "./Loading";
import { API_BASE_URL } from "../config";
import { getAuthConfig, redeemLoginCodeFromUrl } from "../auth";

const Home = () => {
  const [isVerified, setIsVerified] = useState(null); // null = loading, true = verified, false = not verified

  useEffect(() => {
  const verifyUser = async () => {
    try {
      // Arriving from the login page: swap the one-time ?code= for a
      // session token (see ../auth.js).
      await redeemLoginCodeFromUrl();

      const res = await axios.get(`${API_BASE_URL}/auth/me`, getAuthConfig());

      if (res.data && res.data.success) {
        console.log("User verified successfully");
        setIsVerified(true);
      } else {
        console.log("Verification failed - redirecting to login");
        setIsVerified(false);
      }
    } catch (err) {
      console.error("Error verifying user:", err);
      setIsVerified(false);
    }
  };

  verifyUser();
}, []);

  // Redirect if not verified. Kept in its own effect (rather than during
  // render) so it's a side effect React expects, not a render-time mutation.
  useEffect(() => {
    if (isVerified === false) {
      window.location.href = "https://alpha-trade-6k67.vercel.app/login";
    }
  }, [isVerified]);

  // Show loading while verifying
 if (isVerified === null) {
  return <Loading />;
}

  if (isVerified === false) {
    return null;
  }

  return (
    <>
      <TopBar />
      <Dashboard />
    </>
  );
};

export default Home;

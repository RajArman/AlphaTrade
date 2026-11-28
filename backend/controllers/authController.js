import User from "../model/UserModel.js";
import bcrypt from "bcryptjs";
import { createToken, SESSION_TTL_SECONDS } from "../utils/createToken.js";
import { signupSchema, loginSchema, exchangeCodeSchema } from "../utils/validation.js";
import { getDuplicateKeyField, duplicateUserMessage } from "../utils/authErrors.js";
import { issueLoginCode, redeemLoginCode } from "../model/LoginCodeModel.js";

const cookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "none",
  maxAge: SESSION_TTL_SECONDS * 1000, // same lifetime as the JWT itself
};

const publicUser = (user) => ({
  id: user._id,
  email: user.email,
  username: user.username,
});

// The JWT is never put in a response body or a URL any more. Login/signup
// set it as an httpOnly cookie (for same-site deployments) and return a
// one-time `loginCode`, which the dashboard - a different domain - redeems
// at POST /auth/exchange. See model/LoginCodeModel.js.
const startSession = async (res, user) => {
  res.cookie("token", createToken(user._id), cookieOptions);
  return issueLoginCode(user._id);
};

export const signup = async (req, res) => {
  try {
    // Zod validation layer
    const validation = signupSchema.safeParse(req.body);

    if (!validation.success) {
        return res.status(400).json({
            message: validation.error.issues[0].message //ZodError object definitely has an .issues array
        });
    }

    const { email, password, username } = validation.data;

    // One query covers both unique constraints - email and username are
    // each checked, and the message reflects whichever one collided.
    const existingUser = await User.findOne({ $or: [{ email }, { username }] });
    if (existingUser) {
      const duplicateField = existingUser.email === email ? "email" : "username";
      return res.status(409).json({
        success: false,
        message: duplicateUserMessage(duplicateField),
      });
    }

    // Create user
    const hashedPassword = await bcrypt.hash(password, 12);
    const user = await User.create({
      email,
      username,
      password: hashedPassword
    });

    const loginCode = await startSession(res, user);

    // Send response
    res.status(201).json({
      success: true,
      message: "User signed up successfully",
      loginCode,
      user: publicUser(user),
    });
  } catch (error) {
    // Handles the race where two signups for the same email/username pass
    // the check above at nearly the same time - the database's unique
    // index is the real integrity guarantee; this just keeps the response
    // a clean 409 instead of a generic 500.
    const duplicateField = getDuplicateKeyField(error);
    if (duplicateField) {
      return res.status(409).json({
        success: false,
        message: duplicateUserMessage(duplicateField),
      });
    }

    console.error("Signup error:", error);
    res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
};


export const login = async (req, res) => {
  try {
    // VALIDATION LAYER
    const validation = loginSchema.safeParse(req.body);

    if (!validation.success) {
        // Zod 4 errors expose `.issues` (the old `.errors` alias is gone -
        // reading it threw a TypeError and turned bad input into a 500).
        return res.status(400).json({
            message: validation.error.issues[0].message
        });
    }

    const { email, password } = validation.data;

    const user = await User.findOne({ email });
    if (!user) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if(!isMatch) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    const loginCode = await startSession(res, user);

    res.status(200).json({
      success: true,
      message: "User logged in successfully",
      loginCode,
      user: publicUser(user),
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ message: "Login failed" });
  }
};

// POST /auth/exchange { code } -> { token, user }
// Runs on the dashboard's origin right after the redirect. The code works
// once and only within 60s, so even if the redirect URL ends up in browser
// history or a log, it's already useless.
export const exchangeLoginCode = async (req, res) => {
  try {
    const validation = exchangeCodeSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ success: false, message: validation.error.issues[0].message });
    }

    const userId = await redeemLoginCode(validation.data.code);
    if (!userId) {
      return res.status(401).json({ success: false, message: "Login code is invalid or expired" });
    }

    const user = await User.findById(userId).select("-password");
    if (!user) {
      return res.status(401).json({ success: false, message: "User not found" });
    }

    const token = createToken(user._id);
    res.cookie("token", token, cookieOptions);

    return res.status(200).json({ success: true, token, user: publicUser(user) });
  } catch (error) {
    console.error("Login code exchange error:", error);
    return res.status(500).json({ success: false, message: "Login failed" });
  }
};

export const logout = (req, res) => {
  // clearCookie must not receive maxAge (Express 5 warns/ignores it) - the
  // other attributes must match the ones the cookie was set with.
  const { maxAge, ...clearOptions } = cookieOptions;
  res.clearCookie("token", clearOptions);

  return res.status(200).json({ success: true });
};

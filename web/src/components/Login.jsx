import { useState } from "react";
import { getCurrentUser, login } from "../lib/api.js";

// notice: why the login screen is showing, if there is something to say.
export default function Login({ onLoggedIn, notice }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);
  const [error, setError] = useState(null);

  async function handleSubmit(event) {
    event.preventDefault();
    setError(null);
    setLoggingIn(true);

    try {
      await login(username, password);
      const user = await getCurrentUser();

      if (!user) {
        setError("Login succeeded, but the session could not be verified.");
        return;
      }

      onLoggedIn(user);
    } catch (err) {
      setError(err.status === 401 ? "Invalid username or password" : err.message);
    } finally {
      setLoggingIn(false);
    }
  }

  return (
    <main className="page-shell__container">
      <form className="submit-form" onSubmit={handleSubmit}>
        <h1 className="submit-form__title">Log in to Spoolify</h1>
        {notice && <p className="submit-form__message" role="status">{notice}</p>}

        <label htmlFor="login-username">Username</label>
        <input
          id="login-username"
          className="select"
          autoComplete="username"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          required
        />

        <label htmlFor="login-password">Password</label>
        <input
          id="login-password"
          className="select"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          required
        />

        <div className="submit-form__footer">
          {error && (
            <p className="submit-form__message submit-form__message--error" role="alert">
              {error}
            </p>
          )}
          <button className="button button--primary" type="submit" disabled={loggingIn}>
            {loggingIn ? "Logging in…" : "Log in"}
          </button>
        </div>
      </form>
    </main>
  );
}

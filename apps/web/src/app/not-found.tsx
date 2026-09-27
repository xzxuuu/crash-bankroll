import Link from "next/link";

export default function NotFound() {
  return (
    <div className="route-error">
      <span className="eyebrow">404 / off orbit</span>
      <h1>That page drifted away.</h1>
      <p>The route you requested does not exist.</p>
      <Link className="primary-button" href="/">Return to the game</Link>
    </div>
  );
}

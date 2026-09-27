"use client";

export default function Error({ reset }: Readonly<{ error: Error & { digest?: string }; reset: () => void }>) {
  return (
    <div className="route-error" role="alert">
      <span className="eyebrow">Something went off curve</span>
      <h1>Unable to load this view.</h1>
      <p>The interface hit an unexpected state. Retry the view or return to the dashboard.</p>
      <button className="primary-button" type="button" onClick={() => reset()}>Try again</button>
    </div>
  );
}

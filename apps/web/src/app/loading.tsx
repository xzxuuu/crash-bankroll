export default function Loading() {
  return (
    <div className="route-loading" role="status" aria-live="polite">
      <span className="loading-orbit" aria-hidden="true" />
      <span>Loading Orbit Crash…</span>
    </div>
  );
}

import { Link } from 'react-router-dom';

const NotFound = () => {
  return (
    <div
      className="min-h-screen flex items-center justify-center"
      style={{
        background: 'var(--ls-bg-1)',
        color: 'var(--ls-text)',
        // Clear the persistent nav rail drawn by AppShell.
        paddingLeft: 'var(--ls-rail-w)',
      }}
    >
      <div className="text-center">
        <h1 className="text-4xl font-bold mb-4">404</h1>
        <p className="text-xl mb-4" style={{ color: 'var(--ls-text-2)' }}>
          Oops! The page you are looking for could not be found.
        </p>
        <Link to="/" className="underline" style={{ color: 'var(--ls-accent)' }}>
          Back to home
        </Link>
      </div>
    </div>
  );
};

export default NotFound;

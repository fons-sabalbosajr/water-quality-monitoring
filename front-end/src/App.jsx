import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router';
import { ConfigProvider, theme as antdTheme } from 'antd';
import { AuthProvider } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { useTheme } from './context/themeStore';
import ProtectedRoute from './components/ProtectedRoute';
import embLogo from './assets/emblogo.svg';
import PublicVera from './components/vera/PublicVera';

const Login = lazy(() => import('./pages/Login'));
const Register = lazy(() => import('./pages/Register'));
const ForgotPassword = lazy(() => import('./pages/ForgotPassword'));
const ResetPassword = lazy(() => import('./pages/ResetPassword'));
const Welcome = lazy(() => import('./pages/Welcome'));
const Home = lazy(() => import('./pages/Home'));
const PublicDashboard = lazy(() => import('./pages/PublicDashboard'));

const AppLoading = () => (
  <div className="app-splash" role="status" aria-live="polite">
    <div className="app-splash-card">
      {/* <img src={embLogo} alt="Environmental Management Bureau Region III" className="app-splash-logo" /> */}
      <div className="app-splash-ring" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
      <p className="app-splash-title">Water Quality Monitoring System</p>
      <p className="app-splash-sub">Preparing your dashboard…</p>
    </div>
  </div>
);

const AntThemeBridge = ({ children }) => {
  const { theme } = useTheme();
  const isDark = theme === 'dark';

  return (
    <ConfigProvider
      theme={{
        algorithm: isDark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          colorPrimary: '#446ACB',
          colorInfo: '#446ACB',
          colorSuccess: '#7CB675',
          colorWarning: '#f59e0b',
          borderRadius: 8,
          // Mirrors --app-font-family in index.css. antd needs a literal string
          // here (it feeds the value into inline styles), so the two must be
          // kept in sync — index.css is the source of truth.
          fontFamily: "'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif",
          ...(isDark ? {
            colorBgBase: '#0f172a',
            colorBgContainer: '#1e293b',
            colorBgElevated: '#1e293b',
            colorText: '#e2e8f0',
            colorTextSecondary: '#7aa3e5',
            colorBorder: '#2d4a6a',
          } : {}),
        },
      }}
    >
      {children}
    </ConfigProvider>
  );
};

function App() {
  return (
    <ThemeProvider>
      <AntThemeBridge>
        <AuthProvider>
          <BrowserRouter basename="/water-quality-monitoring">
            <Suspense fallback={<AppLoading />}>
              <Routes>
                <Route path="/welcome" element={<Welcome />} />
                <Route path="/admin" element={<Login />} />
                {/* Legacy path. Existing bookmarks, the browser's saved
                    credentials, and any password-reset email already delivered
                    still point at /login, so keep it resolving instead of
                    falling through to the catch-all redirect. */}
                <Route path="/login" element={<Navigate to="/admin" replace />} />
                <Route path="/register" element={<Register />} />
                <Route path="/forgot-password" element={<ForgotPassword />} />
                <Route path="/reset-password/:token" element={<ResetPassword />} />
                <Route path="/public-dashboard" element={<PublicDashboard />} />
                <Route
                  path="/dashboard"
                  element={
                    <ProtectedRoute>
                      <Home />
                    </ProtectedRoute>
                  }
                />
                <Route path="/" element={<Navigate to="/welcome" replace />} />
                <Route path="*" element={<Navigate to="/welcome" replace />} />
              </Routes>
            </Suspense>
            <PublicVera />
          </BrowserRouter>
        </AuthProvider>
      </AntThemeBridge>
    </ThemeProvider>
  );
}

export default App;

import { useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router';
import api from '../api/axios';
import bagongLogo from '../assets/bagongpilipinaslogo.png';
import embLogo from '../assets/emblogo.svg';
import AuthThemeToggle from '../components/AuthThemeToggle';
import './Login.css';

// Reset tokens are 32 random bytes in hex; anything else (usually a link that
// was truncated when copied) can never succeed, so don't ask for a password.
const TOKEN_PATTERN = /^[a-f0-9]{64}$/i;
const INVALID_LINK_MESSAGE = 'This reset link is invalid or has expired.';

const ResetPassword = () => {
  const { token } = useParams();
  const navigate = useNavigate();

  const [form, setForm] = useState({ password: '', confirm: '' });
  const [error, setError] = useState('');
  const [linkError, setLinkError] = useState(TOKEN_PATTERN.test(token || '') ? '' : INVALID_LINK_MESSAGE);
  const [loading, setLoading] = useState(false);

  const handleChange = (e) =>
    setForm((prev) => ({ ...prev, [e.target.name]: e.target.value }));

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (form.password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    if (form.password !== form.confirm) {
      setError('Passwords do not match.');
      return;
    }
    setError('');
    setLoading(true);
    try {
      await api.post(`/auth/reset-password/${token}`, { password: form.password });
      navigate('/admin', { state: { notice: 'Password reset successful. Please sign in.' } });
    } catch (err) {
      // The password was validated above, so a 400 means the token was rejected.
      // Retrying cannot help; the user needs a new link.
      if (err.response?.status === 400) {
        setLinkError(err.response.data?.message || INVALID_LINK_MESSAGE);
      } else {
        setError(err.response?.data?.message || 'Reset failed. Please try again.');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-wrapper">
      <div className="login-bg" aria-hidden="true" />

      <div className="login-card">
        <AuthThemeToggle />
        <div className="login-brand">
          <div className="brand-logos">
            <img src={bagongLogo} alt="Bagong Pilipinas" />
            <div className="logo-divider" />
            <img src={embLogo} alt="Environmental Management Bureau" />
          </div>
          <h1 className="brand-title">Environmental Management Bureau</h1>
          <p className="brand-subtitle">Water Quality Monitoring System</p>
        </div>

        <h2 className="login-heading">Reset Password</h2>

        {(linkError || error) && (
          <div className="alert alert-error" role="alert">
            <span>⚠</span> {linkError || error}
          </div>
        )}

        {linkError ? (
          <p className="login-footer">
            <Link to="/forgot-password">Request a new reset link</Link>
          </p>
        ) : (
          <form onSubmit={handleSubmit} noValidate>
            <div className="form-group">
              <label htmlFor="password">New Password</label>
              <input
                id="password"
                type="password"
                name="password"
                value={form.password}
                onChange={handleChange}
                placeholder="Min. 6 characters"
                required
                autoComplete="new-password"
              />
            </div>

            <div className="form-group">
              <label htmlFor="confirm">Confirm New Password</label>
              <input
                id="confirm"
                type="password"
                name="confirm"
                value={form.confirm}
                onChange={handleChange}
                placeholder="Re-enter password"
                required
                autoComplete="new-password"
              />
            </div>

            <button type="submit" className="btn-primary" disabled={loading}>
              {loading ? 'Resetting…' : 'Reset Password'}
            </button>
          </form>
        )}

        <p className="login-footer" style={{ marginTop: '1.25rem' }}>
          <Link to="/admin">← Back to Sign In</Link>
        </p>
      </div>
    </div>
  );
};

export default ResetPassword;

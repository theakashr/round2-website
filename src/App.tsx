import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Round2AuthProvider } from './context/Round2AuthContext';
import { TeamLoginPage } from './pages/TeamLoginPage';
import { TeamLobbyPage } from './pages/TeamLobbyPage';
import { QuizRunnerPage } from './pages/QuizRunnerPage';
import { SubmissionReceiptPage } from './pages/SubmissionReceiptPage';
import { PublicResultsPage } from './pages/PublicResultsPage';
import { AdminLoginPage } from './pages/AdminLoginPage';
import { AdminConsolePage } from './pages/AdminConsolePage';

export function App() {
  return (
    <Round2AuthProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Navigate to="/login" replace />} />
          <Route path="/login" element={<TeamLoginPage />} />
          <Route path="/lobby" element={<TeamLobbyPage />} />
          <Route path="/quiz" element={<QuizRunnerPage />} />
          <Route path="/submitted" element={<SubmissionReceiptPage />} />
          <Route path="/results" element={<PublicResultsPage />} />
          <Route path="/admin/login" element={<AdminLoginPage />} />
          <Route path="/admin-login" element={<Navigate to="/admin/login" replace />} />
          <Route path="/admin" element={<AdminConsolePage />} />
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </BrowserRouter>
    </Round2AuthProvider>
  );
}

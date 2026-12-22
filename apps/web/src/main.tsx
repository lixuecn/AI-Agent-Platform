import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App as AntApp, ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router-dom';
import {
  installSessionExpiryHandler,
  installSessionIdentityWatcher,
} from './features/auth/session';
import { createQueryClient } from './lib/query-client';
import { createRouter } from './router';
import { theme } from './theme';
import './styles.css';

const queryClient = createQueryClient();
installSessionExpiryHandler(queryClient);
installSessionIdentityWatcher(queryClient);
const router = createRouter();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ConfigProvider locale={zhCN} theme={theme} button={{ autoInsertSpace: false }}>
      <AntApp>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AntApp>
    </ConfigProvider>
  </StrictMode>,
);

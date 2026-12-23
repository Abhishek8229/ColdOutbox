import '@fontsource-variable/familjen-grotesk';
import '@fontsource-variable/ibm-plex-sans';
import '@fontsource-variable/jetbrains-mono';
import './styles/app.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router/dom';
import { ApiError } from './api.ts';
import { TabIndicators } from './components/ui/TabIndicators.tsx';
import { TooltipLayer } from './components/ui/TooltipLayer.tsx';
import { router } from './router.tsx';
import { SessionProvider } from './session.tsx';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Retry only network failures. A 4xx answer (signed out, no access, no permission) is final.
      retry: (count, error) => !(error instanceof ApiError && error.status !== null) && count < 1,
      refetchOnWindowFocus: true,
      staleTime: 2_000,
    },
    mutations: { retry: false },
  },
});

const root = document.getElementById('root');
if (!root) throw new Error('The page is missing its #root element.');

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <SessionProvider>
        <RouterProvider router={router} />
        <TooltipLayer />
        <TabIndicators />
      </SessionProvider>
    </QueryClientProvider>
  </StrictMode>,
);

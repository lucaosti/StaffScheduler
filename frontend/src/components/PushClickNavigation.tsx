/**
 * Opens the page a push notification points at when the app is already open:
 * `public/service-worker.js` focuses the tab and sends it the link. Moving with
 * the router, not a reload, keeps the tab's state. Renders nothing.
 *
 * @author Luca Ostinelli
 */

import React, { useEffect } from 'react';
import { useNavigate } from 'react-router';

const PushClickNavigation: React.FC = () => {
  const navigate = useNavigate();

  useEffect(() => {
    // Absent on a plain-http origin, where there is no push either.
    const { serviceWorker } = navigator;
    if (!serviceWorker) return;
    const open = ({ data }: MessageEvent) => {
      if (data?.type === 'notification-click') navigate(data.link);
    };
    serviceWorker.addEventListener('message', open);
    return () => serviceWorker.removeEventListener('message', open);
  }, [navigate]);

  return null;
};

export default PushClickNavigation;

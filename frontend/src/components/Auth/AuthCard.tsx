/**
 * The centered card shared by the pages a signed-out person sees.
 *
 * @author Luca Ostinelli
 */

import React from 'react';
import { useTranslation } from 'react-i18next';

const AuthCard: React.FC<{ subtitle: string; children: React.ReactNode }> = ({ subtitle, children }) => {
  const { t } = useTranslation();
  return (
    <div className="min-vh-100 d-flex align-items-center justify-content-center bg-body-tertiary">
      <div className="container">
        <div className="row justify-content-center">
          <div className="col-md-6 col-lg-4">
            <div className="card shadow">
              <div className="card-body p-4">
                <div className="text-center mb-4">
                  <i className="bi bi-calendar-check-fill text-primary" style={{ fontSize: '3rem' }} aria-hidden="true"></i>
                  <h3 className="mt-2">{t('app.title')}</h3>
                  <p className="text-muted">{subtitle}</p>
                </div>
                {children}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AuthCard;

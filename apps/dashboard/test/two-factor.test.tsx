import { screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { axeViolations } from './axe';
import { A1, modelPrice, planApproval, project, settings } from './fixtures';
import { ME, problem, url } from './handlers';
import { renderApp } from './render';
import { server } from './server';

/** IN-138: the owner enrols an authenticator app from Settings, which merge approvals need (step-up TOTP). */
const SECRET = 'JBSWY3DPEHPK3PXP';
const URI = `otpauth://totp/Aether:po%40aether.test?secret=${SECRET}&issuer=Aether`;

function settingsPage(mfaEnabled: boolean) {
  let me = { ...ME, user: { ...ME.user, mfaEnabled } };
  const verified: unknown[] = [];
  server.use(
    http.get(url('/api/v1/auth/me'), () => HttpResponse.json(me)),
    http.get(url('/api/v1/settings'), () => HttpResponse.json(settings())),
    http.get(url('/api/v1/settings/model-prices'), () => HttpResponse.json({ items: [modelPrice()] })),
    http.post(url('/api/v1/auth/totp/enroll'), () => HttpResponse.json({ secret: SECRET, otpauthUri: URI })),
    http.post(url('/api/v1/auth/totp/verify'), async ({ request }) => {
      const body = (await request.json()) as { code: string };
      verified.push(body);
      if (body.code !== '654321') return problem(401, 'MFA_REQUIRED', 'Invalid TOTP code', 'Enter the current 6-digit code from your authenticator app');
      me = { ...me, user: { ...me.user, mfaEnabled: true } };
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return verified;
}

describe('two-factor setup (IN-138)', () => {
  it('enrols an authenticator app: shows the key, confirms a code, then says it is on', async () => {
    const verified = settingsPage(false);
    const { user, container } = renderApp('/settings');
    const section = await screen.findByRole('region', { name: 'Two-factor authentication' });
    expect(section).toHaveTextContent('Off');
    await user.click(within(section).getByRole('button', { name: 'Set up two-factor' }));
    expect(await within(section).findByText(SECRET)).toBeInTheDocument();
    expect(within(section).getByRole('link', { name: 'Open in an authenticator app' })).toHaveAttribute('href', URI);
    await user.type(within(section).getByLabelText('Code from the app'), '111111');
    await user.click(within(section).getByRole('button', { name: 'Turn on two-factor' }));
    expect(await within(section).findByRole('alert')).toHaveTextContent('Enter the current 6-digit code');
    await user.clear(within(section).getByLabelText('Code from the app'));
    await user.type(within(section).getByLabelText('Code from the app'), '654321');
    await user.click(within(section).getByRole('button', { name: 'Turn on two-factor' }));
    expect(await within(section).findByRole('status')).toHaveTextContent('Two-factor is on');
    expect(verified).toEqual([{ code: '111111' }, { code: '654321' }]);
    await waitFor(() => expect(within(section).queryByText(SECRET)).not.toBeInTheDocument());
    expect(await axeViolations(container)).toEqual([]);
  });

  it('says two-factor is on, with no setup button, once enrolled', async () => {
    settingsPage(true);
    renderApp('/settings');
    const section = await screen.findByRole('region', { name: 'Two-factor authentication' });
    expect(await within(section).findByText(/Two-factor is on/)).toBeInTheDocument();
    expect(within(section).queryByRole('button', { name: 'Set up two-factor' })).not.toBeInTheDocument();
  });

  it('a merge approval without two-factor links to the setup instead of asking for a code', async () => {
    server.use(
      http.get(url('/api/v1/projects'), () => HttpResponse.json({ items: [project()] })),
      http.get(url(`/api/v1/approvals/${A1}`), () => HttpResponse.json(planApproval({ kind: 'merge' }))),
      http.post(url(`/api/v1/approvals/${A1}/approve`), () => problem(401, 'MFA_REQUIRED', 'TOTP required', 'enrol TOTP before deciding this kind of approval')),
    );
    const { user } = renderApp(`/approvals/${A1}`);
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('needs two-factor');
    expect(within(alert).getByRole('link', { name: 'Set up two-factor in Settings' })).toHaveAttribute('href', '/settings#two-factor');
    expect(screen.queryByLabelText('Authenticator code')).not.toBeInTheDocument();
  });
});

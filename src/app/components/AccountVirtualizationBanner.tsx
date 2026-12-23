import React, { useState } from 'react';
import { Eye, Loader2, LogOut } from 'lucide-react';
import { Button } from '@/app/components/ui/Button';
import { useSettings } from '@/app/contexts/SettingsContext';
import { type AuthUser, stopAccountVirtualization } from '@/app/lib/auth';
import { toast } from 'sonner';

type Props = {
  session: AuthUser;
  onExit: (user: AuthUser) => void;
};

export const AccountVirtualizationBanner: React.FC<Props> = ({ session, onExit }) => {
  const { t } = useSettings();
  const [busy, setBusy] = useState(false);
  const imp = session.impersonation;
  if (!imp?.active) return null;

  const byLabel = imp.by.name || imp.by.email || 'superadmin';

  const handleExit = async () => {
    setBusy(true);
    try {
      const user = await stopAccountVirtualization();
      toast.success(t('virtualize_exit_ok'));
      onExit(user);
      // Recarga para restaurar flota/caché del superadmin.
      window.location.assign(`${import.meta.env.BASE_URL || '/'}`);
    } catch (e: unknown) {
      toast.error(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <div className="sticky top-0 z-40 border-b border-amber-300 bg-amber-50 text-amber-950">
      <div className="max-w-7xl mx-auto px-4 py-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-start gap-2 min-w-0">
          <Eye className="h-4 w-4 mt-0.5 shrink-0 text-amber-700" />
          <div className="min-w-0 text-sm">
            <p className="font-semibold leading-tight">
              {t('virtualize_banner_title', { name: session.name, email: session.email })}
            </p>
            <p className="text-xs text-amber-800/90 mt-0.5">
              {t('virtualize_banner_hint', { by: byLabel })}
            </p>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0 border-amber-400 bg-white hover:bg-amber-100 text-amber-950"
          disabled={busy}
          onClick={() => void handleExit()}
        >
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin mr-1.5" />
          ) : (
            <LogOut className="h-4 w-4 mr-1.5" />
          )}
          {t('virtualize_exit')}
        </Button>
      </div>
    </div>
  );
};

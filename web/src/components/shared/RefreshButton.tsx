import React, { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { appAlert } from '@/lib/notify';
import { Button } from '@/components/ui/button';

interface RefreshButtonProps {
  label: string;
  /** Tải lại dữ liệu; trả về false nếu lỗi (trang tự báo lỗi của mình) */
  onRefresh: () => Promise<boolean>;
  className?: string;
}

export const RefreshButton: React.FC<RefreshButtonProps> = ({ label, onRefresh, className }) => {
  const [busy, setBusy] = useState(false);

  const handleClick = async () => {
    setBusy(true);
    try {
      // Node trả lời trong vài mili giây: quay tối thiểu 600ms để người dùng thấy nút có chạy
      const [ok] = await Promise.all([onRefresh(), new Promise((r) => setTimeout(r, 600))]);
      if (ok) {
        appAlert.success('Đã cập nhật dữ liệu mới nhất', {
          id: 'refreshed',
          description: `Lúc ${new Date().toLocaleTimeString('vi-VN')}`,
          durationMs: 2500,
        });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button variant="outline" className={className} onClick={handleClick} disabled={busy}>
      <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} />
      <span>{label}</span>
    </Button>
  );
};

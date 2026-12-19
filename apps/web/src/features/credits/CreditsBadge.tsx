import { ThunderboltFilled } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { useCreditAccount } from './api';
import { formatCredits } from './labels';

/** 页头可用积分（03 REQ-007.01）。 */
export function CreditsBadge() {
  const { data } = useCreditAccount();
  if (!data) return null;
  return (
    <Link
      to="/account/credits"
      className="credits-badge"
      aria-label={`可用积分 ${data.available}`}
      data-testid="header-credits"
    >
      <ThunderboltFilled />
      <span>{formatCredits(data.available)}</span>
    </Link>
  );
}

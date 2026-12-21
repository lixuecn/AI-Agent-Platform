import { useQuery } from '@tanstack/react-query';
import type { DeveloperRewardsView } from '@agent-studio/contracts';
import { api } from '../../lib/api-client';
import { useSession } from '../auth/session';
import { type DateRange, qs, sameUserPlaceholder } from '../credits/api';

/** 开发者贡献奖励：余额与流水（11 REQ-004）。缓存键带用户 ID，换账号不会显示上一个用户的数据。 */
export function useDeveloperRewards(params: DateRange & { page: number }) {
  const { user } = useSession();
  return useQuery({
    queryKey: ['developer-rewards', 'list', user?.id, params] as const,
    queryFn: () => api.get<DeveloperRewardsView>(`/developer/rewards${qs({ ...params })}`),
    enabled: !!user,
    placeholderData: sameUserPlaceholder<DeveloperRewardsView>(user?.id),
  });
}

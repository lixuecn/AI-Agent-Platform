import { Button, Col, Flex, Input, Row, Select, Typography } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import {
  AGENT_CATEGORIES,
  AGENT_CATEGORY_LABELS,
  MARKET_SORT_LABELS,
  MARKET_SORTS,
  type MarketSort,
} from '@agent-studio/contracts';
import { Empty, ErrorState, Loading } from '../../components/state';
import { AgentCard } from '../../features/marketplace/AgentCard';
import { MARKET_KEY, type MarketFilters, useMarketList } from '../../features/marketplace/api';
import { ApiError } from '../../lib/api-client';
import { useCapabilities } from '../../features/registry/api';
import { usePageTitle } from '../../lib/use-page-title';

const FILTER_KEYS = ['keyword', 'capabilityId', 'category', 'tags', 'mode'] as const;

/** 筛选条件保存在地址栏：可分享、可后退。 */
function useFilters(): [MarketFilters, (patch: Partial<MarketFilters>) => void] {
  const [sp, setSp] = useSearchParams();
  const sort = sp.get('sort');
  const filters: MarketFilters = {
    sort: MARKET_SORTS.includes(sort as MarketSort) ? (sort as MarketSort) : 'recommended',
  };
  for (const k of FILTER_KEYS) {
    const v = sp.get(k);
    if (v) filters[k] = v;
  }
  const update = (patch: Partial<MarketFilters>) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setSp(next, { replace: true });
  };
  return [filters, update];
}

/** Agent 市场（12 REQ-004.02）。 */
export function Market() {
  usePageTitle('Agent 市场');
  const [filters, update] = useFilters();
  const caps = useCapabilities();
  const list = useMarketList(filters);
  const qc = useQueryClient();
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = FILTER_KEYS.some((k) => filters[k]);

  return (
    <Flex vertical gap={20}>
      <div>
        <Typography.Title level={2} style={{ marginBottom: 4 }}>
          Agent 市场
        </Typography.Title>
        <Typography.Text type="secondary">
          浏览已审核发布的外部 Agent 服务。任务数据将发送给独立服务方处理，请查看各服务的数据声明。
        </Typography.Text>
      </div>

      <Row gutter={[12, 12]}>
        <Col xs={24} md={8}>
          <Input.Search
            key={filters.keyword ?? ''}
            defaultValue={filters.keyword}
            placeholder="搜索名称或描述"
            aria-label="搜索服务"
            allowClear
            maxLength={100}
            onSearch={(v) => update({ keyword: v.trim() || undefined })}
          />
        </Col>
        <Col xs={12} md={4}>
          <Select
            aria-label="能力"
            placeholder="全部能力"
            allowClear
            style={{ width: '100%' }}
            value={filters.capabilityId}
            loading={caps.isLoading}
            options={(caps.data ?? []).map((c) => ({ value: c.id, label: c.name }))}
            onChange={(v) => update({ capabilityId: v })}
          />
        </Col>
        <Col xs={12} md={4}>
          <Select
            aria-label="分类"
            placeholder="全部分类"
            allowClear
            style={{ width: '100%' }}
            value={filters.category}
            options={AGENT_CATEGORIES.map((c) => ({ value: c, label: AGENT_CATEGORY_LABELS[c] }))}
            onChange={(v) => update({ category: v })}
          />
        </Col>
        <Col xs={12} md={4}>
          <Select
            aria-label="执行模式"
            placeholder="全部模式"
            allowClear
            style={{ width: '100%' }}
            value={filters.mode}
            options={[
              { value: 'sync', label: '同步' },
              { value: 'async', label: '异步' },
            ]}
            onChange={(v) => update({ mode: v })}
          />
        </Col>
        <Col xs={12} md={4}>
          <Select
            aria-label="排序"
            style={{ width: '100%' }}
            value={filters.sort}
            options={MARKET_SORTS.map((s) => ({ value: s, label: MARKET_SORT_LABELS[s] }))}
            onChange={(v) => update({ sort: v })}
          />
        </Col>
      </Row>
      {filters.tags && (
        <Typography.Text>
          标签：{filters.tags}{' '}
          <Button type="link" size="small" onClick={() => update({ tags: undefined })}>
            清除
          </Button>
        </Typography.Text>
      )}

      {list.isPending ? (
        <Loading />
      ) : list.isError && items.length === 0 ? (
        <ErrorState error={list.error} onRetry={() => void list.refetch()} />
      ) : items.length === 0 && !list.hasNextPage ? (
        <Empty
          description={filtered ? '没有符合条件的服务，试试其他关键词或筛选' : '市场里还没有服务'}
          action={
            filtered ? (
              <Button
                onClick={() => update(Object.fromEntries(FILTER_KEYS.map((k) => [k, undefined])))}
              >
                清除筛选
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <Row gutter={[16, 16]} style={{ opacity: list.isPlaceholderData ? 0.6 : 1 }}>
            {items.map((a) => (
              <Col key={a.id} xs={24} md={12} xl={8}>
                <AgentCard agent={a} />
              </Col>
            ))}
          </Row>
          {list.hasNextPage && (
            <Flex vertical align="center" gap={8}>
              {/* 后端每次最多检查有限条数：本次没找到可展示的服务时仍可继续向后查找（CR） */}
              {items.length === 0 && (
                <Typography.Text type="secondary">
                  已检查的服务暂不可用，可以继续向后查找
                </Typography.Text>
              )}
              <Button loading={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
                {items.length === 0 ? '继续查找' : '加载更多'}
              </Button>
            </Flex>
          )}
          {list.isFetchNextPageError && (
            <Flex vertical align="center" gap={4}>
              <Typography.Text type="danger">
                {list.error instanceof ApiError ? list.error.message : '加载下一页失败，请重试'}
              </Typography.Text>
              {/* 推荐与评分排序的统计刷新后旧游标失效（16 CR I-06）：清空已加载的页，从第一页重新查询 */}
              <Button
                size="small"
                type="link"
                onClick={() => void qc.resetQueries({ queryKey: [...MARKET_KEY, 'list', filters] })}
              >
                从第一页重新加载
              </Button>
            </Flex>
          )}
        </>
      )}
    </Flex>
  );
}

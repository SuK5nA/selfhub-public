import { budgetSummarySchema, encodeUlid, type BudgetSummary } from '@selfhub/shared';
import type { FastifyInstance } from 'fastify';
import { requireAccess } from './auth.js';
import type { PrismaClient } from './generated/prisma/client.js';

const DEFAULT_MONTHLY_BUDGET = 50;
const DEFAULT_WARNING_RATIO = 0.8;

const ZERO_RANDOM = new Uint8Array(10);

function minUlidAt(ms: number): string {
  return encodeUlid(ms, ZERO_RANDOM);
}

export function getBudgetConfig() {
  const limitRaw = process.env.MODEL_MONTHLY_BUDGET?.trim();
  const limitParsed = limitRaw ? Number(limitRaw) : NaN;
  const monthlyLimit = Number.isFinite(limitParsed) && limitParsed > 0 ? limitParsed : DEFAULT_MONTHLY_BUDGET;

  const ratioRaw = process.env.MODEL_BUDGET_WARNING_RATIO?.trim();
  const ratioParsed = ratioRaw ? Number(ratioRaw) : NaN;
  const warningRatio = Number.isFinite(ratioParsed) && ratioParsed > 0 && ratioParsed <= 1
    ? ratioParsed
    : DEFAULT_WARNING_RATIO;

  return { monthlyLimit, warningRatio };
}

function roundCost(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export async function getMonthlyBudgetSummary(db: PrismaClient, now = new Date()): Promise<BudgetSummary> {
  const { monthlyLimit, warningRatio } = getBudgetConfig();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);

  const [monthAgg, dayAgg] = await Promise.all([
    db.modelUsage.aggregate({
      where: { id: { gte: minUlidAt(monthStart.getTime()) } },
      _sum: { cost: true },
    }),
    db.modelUsage.aggregate({
      where: { id: { gte: minUlidAt(dayStart.getTime()) } },
      _sum: { cost: true },
    }),
  ]);

  const monthCost = roundCost(monthAgg._sum.cost ?? 0);
  const todayCost = roundCost(dayAgg._sum.cost ?? 0);

  let status: BudgetSummary['status'] = 'ok';
  let pausedReason: string | null = null;
  if (monthCost >= monthlyLimit) {
    status = 'exceeded';
    pausedReason = `本月模型费用已达上限（${monthCost} / ${monthlyLimit}），已自动暂停高耗自动运行与后台巡检`;
  } else if (monthCost >= monthlyLimit * warningRatio) {
    status = 'warning';
  }

  const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  return budgetSummarySchema.parse({
    month,
    monthly_limit: monthlyLimit,
    warning_ratio: warningRatio,
    month_cost: monthCost,
    today_cost: todayCost,
    status,
    paused_reason: pausedReason,
  });
}

export function registerBudgetRoutes(app: FastifyInstance, db: PrismaClient) {
  app.get('/api/budget', { preHandler: requireAccess }, async () => {
    const data = await getMonthlyBudgetSummary(db);
    return { ok: true, data };
  });
}

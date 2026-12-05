/**
 * 日志清理调度器
 * 定期清理超过指定天数的旧日志
 */

import { databaseService } from './database';
import { cleanupOldAccessLogs } from './access-tracking';
import { cleanupExpiredBans } from './ip-management';
import { Logger } from './logger';

export class LogCleanupScheduler {
  private static instance: LogCleanupScheduler;
  private logger = Logger.getInstance();
  private intervalId: NodeJS.Timeout | null = null;
  private isRunning = false;
  private nextCleanupAt: Date | null = null;

  // 清理间隔（毫秒）- 默认每24小时清理一次
  private readonly CLEANUP_INTERVAL = 24 * 60 * 60 * 1000; // 24小时

  // 日志保留天数 - 默认保留30天（1个月）
  private readonly RETENTION_DAYS = 30;

  private constructor() {}

  static getInstance(): LogCleanupScheduler {
    if (!LogCleanupScheduler.instance) {
      LogCleanupScheduler.instance = new LogCleanupScheduler();
    }
    return LogCleanupScheduler.instance;
  }

  /**
   * 启动日志清理调度器
   */
  start(): void {
    if (this.isRunning) {
      this.logger.warn('日志清理调度器已在运行中');
      return;
    }

    this.logger.info('启动日志清理调度器', {
      type: 'log_cleanup',
      interval: `${this.CLEANUP_INTERVAL / 1000 / 60 / 60}小时`,
      retentionDays: this.RETENTION_DAYS
    });

    this.nextCleanupAt = new Date(Date.now() + this.CLEANUP_INTERVAL);

    // 立即执行一次清理检查
    this.performScheduledCleanup();

    // 设置定时器（unref 避免阻止脚本/测试进程正常退出）
    this.intervalId = setInterval(() => {
      this.nextCleanupAt = new Date(Date.now() + this.CLEANUP_INTERVAL);
      this.performScheduledCleanup();
    }, this.CLEANUP_INTERVAL);
    if (typeof this.intervalId.unref === 'function') {
      this.intervalId.unref();
    }

    this.isRunning = true;
  }

  /**
   * 停止日志清理调度器
   */
  stop(): void {
    if (!this.isRunning) {
      this.logger.warn('日志清理调度器未在运行');
      return;
    }

    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }

    this.nextCleanupAt = null;
    this.isRunning = false;
    this.logger.info('日志清理调度器已停止');
  }

  /**
   * 执行系统日志、访问日志和过期封禁的分块清理（不触及图片/分组/配置业务表）
   */
  private async runCleanupTasks(retentionDays: number): Promise<{
    deletedSystemLogs: number;
    deletedAccessLogs: number;
    deletedExpiredBans: number;
    totalDeleted: number;
  }> {
    const deletedSystemLogs = await databaseService.cleanupOldLogs(retentionDays);
    const deletedAccessLogs = await cleanupOldAccessLogs(retentionDays).catch((err) => {
      this.logger.warn('清理旧访问日志失败', {
        type: 'log_cleanup',
        error: err instanceof Error ? err.message : String(err)
      });
      return 0;
    });
    const deletedExpiredBans = await cleanupExpiredBans().catch((err) => {
      this.logger.warn('清理过期IP封禁记录失败', {
        type: 'log_cleanup',
        error: err instanceof Error ? err.message : String(err)
      });
      return 0;
    });

    return {
      deletedSystemLogs,
      deletedAccessLogs,
      deletedExpiredBans,
      totalDeleted: deletedSystemLogs + deletedAccessLogs + deletedExpiredBans
    };
  }

  /**
   * 执行计划的日志清理
   */
  private async performScheduledCleanup(): Promise<void> {
    try {
      this.logger.info('开始执行计划日志清理', {
        type: 'log_cleanup',
        operation: 'scheduled_cleanup',
        retentionDays: this.RETENTION_DAYS
      });

      const stats = await this.runCleanupTasks(this.RETENTION_DAYS);

      if (stats.totalDeleted > 0) {
        this.logger.info('计划日志清理执行成功', {
          type: 'log_cleanup',
          operation: 'scheduled_cleanup',
          deletedCount: stats.deletedSystemLogs,
          deletedSystemLogs: stats.deletedSystemLogs,
          deletedAccessLogs: stats.deletedAccessLogs,
          deletedExpiredBans: stats.deletedExpiredBans,
          retentionDays: this.RETENTION_DAYS
        });
      } else {
        this.logger.debug('没有需要清理的旧日志', {
          type: 'log_cleanup',
          operation: 'scheduled_cleanup',
          retentionDays: this.RETENTION_DAYS
        });
      }
    } catch (error) {
      this.logger.error('执行计划日志清理时发生错误', error instanceof Error ? error : undefined, {
        type: 'log_cleanup',
        operation: 'scheduled_cleanup',
        error: error instanceof Error ? error.message : String(error),
        retentionDays: this.RETENTION_DAYS
      });
    }
  }

  /**
   * 手动执行日志清理
   */
  async performManualCleanup(retentionDays?: number): Promise<{
    success: boolean;
    deletedCount?: number;
    deletedSystemLogs?: number;
    deletedAccessLogs?: number;
    deletedExpiredBans?: number;
    error?: string;
  }> {
    try {
      const days = retentionDays || this.RETENTION_DAYS;

      this.logger.info('开始执行手动日志清理', {
        type: 'log_cleanup',
        operation: 'manual_cleanup',
        retentionDays: days
      });

      const stats = await this.runCleanupTasks(days);

      this.logger.info('手动日志清理执行成功', {
        type: 'log_cleanup',
        operation: 'manual_cleanup',
        deletedCount: stats.deletedSystemLogs,
        deletedSystemLogs: stats.deletedSystemLogs,
        deletedAccessLogs: stats.deletedAccessLogs,
        deletedExpiredBans: stats.deletedExpiredBans,
        retentionDays: days
      });

      return {
        success: true,
        deletedCount: stats.deletedSystemLogs,
        deletedSystemLogs: stats.deletedSystemLogs,
        deletedAccessLogs: stats.deletedAccessLogs,
        deletedExpiredBans: stats.deletedExpiredBans
      };
    } catch (error) {
      this.logger.error('手动日志清理执行失败', error instanceof Error ? error : undefined, {
        type: 'log_cleanup',
        operation: 'manual_cleanup',
        error: error instanceof Error ? error.message : String(error),
        retentionDays: retentionDays || this.RETENTION_DAYS
      });

      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }

  /**
   * 获取调度器状态
   */
  getStatus(): {
    isRunning: boolean;
    interval: number;
    retentionDays: number;
    intervalHours: number;
  } {
    return {
      isRunning: this.isRunning,
      interval: this.CLEANUP_INTERVAL,
      retentionDays: this.RETENTION_DAYS,
      intervalHours: this.CLEANUP_INTERVAL / (1000 * 60 * 60)
    };
  }

  /**
   * 获取下次清理时间
   */
  getNextCleanupTime(): Date | null {
    if (!this.isRunning) {
      return null;
    }

    return this.nextCleanupAt ? new Date(this.nextCleanupAt.getTime()) : null;
  }
}

export default LogCleanupScheduler;

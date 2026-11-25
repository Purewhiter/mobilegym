/**
 * FileManager Navigation Handler
 *
 * Handles system integration: back handler, route tracking, and per-activity navigator.
 * Cross-app callers指定具体子页时使用 intent.route（IntentResolver 让 caller hint 优先于
 * filter.route），OS 直接 navigateToActivity 到目标路由，不需要 App 端再做 dispatch。
 */
import React, { useCallback, useEffect, useRef } from 'react';
import { useNavigate, UNSAFE_NavigationContext } from 'react-router-dom';
import { useAppNavigationHandler } from '../../../os/hooks/useAppNavigationHandler';
import { AppNavigatorRegistry } from '../../../os/AppNavigatorRegistry';
import { useActivityContext } from '../../../os/ActivityContext';
import { TaskManager } from '../../../os/TaskManager';

export const FileManagerNavigationHandler: React.FC = () => {
  const navigate = useNavigate();
  const { navigator } = React.useContext(UNSAFE_NavigationContext);
  const { taskId, activityId } = useActivityContext();

  const handleBack = useCallback((): boolean => {
    const index = (navigator as any).index || 0;
    if (index > 0) {
      navigate(-1);
      return true;
    }
    return false;
  }, [navigate, navigator]);

  const backRef = useRef(handleBack);
  backRef.current = handleBack;

  useAppNavigationHandler('file_manager', { onBack: handleBack });

  // Activity-level navigator registration for the task's root activity (foreign-task and stacked
  // activities are registered by useAppNavigationHandler).
  useEffect(() => {
    if (!activityId) return;
    const state = TaskManager.getState();
    const task = taskId ? state.tasks.find(t => t.taskId === taskId) : null;
    const isInForeignTask = task != null && task.rootAppId !== 'file_manager';
    const isTaskRoot = task == null || task.stack[0]?.activityId === activityId;
    if (isInForeignTask || !isTaskRoot) return;

    const activityNav = {
      navigate: (path: string, opts?: { replace?: boolean }) => {
        navigate(path, { replace: opts?.replace ?? true });
      },
      back: () => backRef.current(),
    };
    AppNavigatorRegistry.registerActivity(activityId, activityNav, 'file_manager');
    return () => {
      AppNavigatorRegistry.unregisterActivity(activityId, activityNav);
    };
  }, [activityId, navigate, taskId]);

  return null;
};

import React, { useCallback, useEffect, useRef } from 'react';
import { useNavigate, useLocation, UNSAFE_NavigationContext } from 'react-router-dom';
import { AppNavigatorRegistry } from '../../../os/AppNavigatorRegistry';
import { useAppNavigationHandler } from '../../../os/hooks/useAppNavigationHandler';
import { useActivityContext } from '../../../os/ActivityContext';
import { TaskManager } from '../../../os/TaskManager';

// 标准 App 桥接：系统返回/路由观测/（可选）外部导航
export const AlipayNavigationHandler: React.FC = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { taskId, activityId } = useActivityContext();
  const { navigator } = React.useContext(UNSAFE_NavigationContext);
  const historyIndexRef = useRef(0);

  useEffect(() => {
    const memoryNavigator = navigator as any;
    if (typeof memoryNavigator?.index === 'number') {
      historyIndexRef.current = memoryNavigator.index;
    }
  }, [location, navigator]);

  const handleBackPress = useCallback((): boolean => {
    const memoryNavigator = navigator as any;
    const currentIndex =
      typeof memoryNavigator?.index === 'number' ? memoryNavigator.index : historyIndexRef.current;

    if (currentIndex > 0) {
      navigate(-1);
      return true;
    }
    return false;
  }, [navigate, navigator]);

  const backRef = useRef(handleBackPress);
  backRef.current = handleBackPress;

  // Per-activity navigation registration for the task's root activity (foreign-task and stacked
  // activities are registered by useAppNavigationHandler).
  useEffect(() => {
    if (!activityId) return;
    const state = TaskManager.getState();
    const task = taskId ? state.tasks.find(t => t.taskId === taskId) : null;
    const isInForeignTask = task != null && task.rootAppId !== 'alipay';
    const isTaskRoot = task == null || task.stack[0]?.activityId === activityId;
    if (isInForeignTask || !isTaskRoot) return;

    // 默认 replace=true 兼容已有调用，但尊重显式 { replace: false }（singleTask 启动需要 push 才能保留 '/' 在历史栈底）。
    const activityNav = {
      navigate: (path: string, opts?: { replace?: boolean }) => {
        navigate(path, { replace: opts?.replace ?? true });
      },
      back: () => backRef.current(),
    };
    AppNavigatorRegistry.registerActivity(activityId, activityNav, 'alipay');

    return () => {
      AppNavigatorRegistry.unregisterActivity(activityId, activityNav);
    };
  }, [activityId, navigate, taskId]);

  // Per-app navigation registration (app-lifecycle level)
  useAppNavigationHandler('alipay', { onBack: handleBackPress });

  return null;
};

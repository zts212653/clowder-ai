import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFriendsNavTitle,
  buildSchedulesNavTitle,
  shouldShowDataNav,
  shouldShowFriendsNavDot,
  shouldShowSchedulesErrorDot,
} from "../src/lib/navRail.ts";

test("shouldShowDataNav hides Shared DB entry when empty unless DataView is currently active", () => {
  assert.equal(shouldShowDataNav(0, false), false);
  assert.equal(shouldShowDataNav(undefined, false), false);
  assert.equal(shouldShowDataNav(-1, false), false);
  assert.equal(shouldShowDataNav(Number.NaN, false), false);

  assert.equal(shouldShowDataNav(1, false), true);
  assert.equal(shouldShowDataNav(5, false), true);

  // Keep the nav tab visible while the user is actively viewing DataView even if all tables were dropped;
  // leaving DataView (dataActive -> false) then collapses it cleanly.
  assert.equal(shouldShowDataNav(0, true), true);
  assert.equal(shouldShowDataNav(3, true), true);
});

test("Issue #249: Cat Friends nav dot only shows for pending requests, not persistent online presence", () => {
  assert.equal(shouldShowFriendsNavDot({ friendsOnlineCount: 0, friendsPendingCount: 0 }), false);
  assert.equal(shouldShowFriendsNavDot({ friendsOnlineCount: 1, friendsPendingCount: 0 }), false);
  assert.equal(shouldShowFriendsNavDot({ friendsOnlineCount: 5 }), false);
  assert.equal(shouldShowFriendsNavDot({ friendsOnlineCount: 2, friendsPendingCount: -1 }), false);
  assert.equal(shouldShowFriendsNavDot({ friendsOnlineCount: 2, friendsPendingCount: Number.NaN }), false);

  assert.equal(shouldShowFriendsNavDot({ friendsOnlineCount: 0, friendsPendingCount: 1 }), true);
  assert.equal(shouldShowFriendsNavDot({ friendsOnlineCount: 3, friendsPendingCount: 2 }), true);

  assert.equal(
    buildFriendsNavTitle({ friendsCount: 3, friendsOnlineCount: 1, friendsPendingCount: 0 }, false),
    "猫猫好友 · 1/3 在线",
  );
  assert.equal(
    buildFriendsNavTitle({ friendsCount: 3, friendsOnlineCount: 1, friendsPendingCount: 0 }, true),
    "Cat Friends · 1/3 online",
  );
  assert.equal(
    buildFriendsNavTitle({ friendsCount: 3, friendsOnlineCount: 1, friendsPendingCount: 2 }, false),
    "猫猫好友 · 2 条待同意申请",
  );
  assert.equal(
    buildFriendsNavTitle({ friendsCount: 3, friendsOnlineCount: 1, friendsPendingCount: 1 }, true),
    "Cat Friends · 1 pending request",
  );
  assert.equal(
    buildFriendsNavTitle({ friendsCount: 3, friendsOnlineCount: 1, friendsPendingCount: 2 }, true),
    "Cat Friends · 2 pending requests",
  );
  assert.equal(
    buildFriendsNavTitle({ friendsCount: 2, friendsOnlineCount: 0, friendsPendingCount: 0 }, false),
    "猫猫好友 · 2",
  );
  assert.equal(
    buildFriendsNavTitle({ friendsCount: 0, friendsOnlineCount: 0, friendsPendingCount: 0 }, true),
    "Cat Friends",
  );
});

test("Schedules nav dot surfaces active schedule errors when not running", () => {
  assert.equal(shouldShowSchedulesErrorDot({ schedulesRunning: false, schedulesErrorCount: 0 }), false);
  assert.equal(shouldShowSchedulesErrorDot({ schedulesRunning: false, schedulesErrorCount: 1 }), true);
  assert.equal(shouldShowSchedulesErrorDot({ schedulesRunning: true, schedulesErrorCount: 2 }), false);

  assert.equal(
    buildSchedulesNavTitle({ schedulesCount: 2, schedulesRunning: false, schedulesErrorCount: 1 }, false),
    "定时任务 · 1 项异常",
  );
  assert.equal(
    buildSchedulesNavTitle({ schedulesCount: 2, schedulesRunning: false, schedulesErrorCount: 2 }, true),
    "Schedules · 2 errors",
  );
  assert.equal(
    buildSchedulesNavTitle({ schedulesCount: 2, schedulesRunning: true, schedulesErrorCount: 1 }, false),
    "定时任务 · 2 运行中 · 1 项异常",
  );
  assert.equal(
    buildSchedulesNavTitle({ schedulesCount: 2, schedulesRunning: false, schedulesErrorCount: 0 }, false),
    "定时任务 · 2",
  );
});

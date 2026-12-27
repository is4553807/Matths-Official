const { DEFAULT_CURRICULUM_ID } = require("../constants/curricula");
const {
    getKoreanDateKey,
    lifecycleSessionView,
    synchronizeUserLifecycle,
} = require("../services/userLifecycleService");
const {
    synchronizeAccountAccess,
} = require("../services/accountAccessService");
const {
    getActiveAcademyPlan,
} = require("../services/academyPlanService");
const {
    serviceUrl,
} = require("../services/serviceUrlService");

function isAdminSessionUser(user) {
    return user?.role === "admin";
}

function isTeacherSessionUser(user) {
    return user?.role === "teacher";
}

function loginUrlForRequest(req, query = "") {
    const pathname = String(req.originalUrl || req.path || "").split(/[?#]/, 1)[0];
    const suffix = query ? `?${query}` : "";
    if (pathname === "/admin" || pathname.startsWith("/admin/") || pathname.startsWith("/archive/admin")) {
        return serviceUrl("admin", `/admin/login${suffix}`);
    }
    if (pathname === "/academy" || pathname.startsWith("/academy/")) {
        return serviceUrl("academy", `/academy/login${suffix}`);
    }
    return serviceUrl("public", `/login${suffix}`);
}

function studentAccessError() {
    const error = new Error("학생 계정만 이용할 수 있는 학습 화면입니다.");
    error.status = 403;
    error.code = "STUDENT_ACCESS_REQUIRED";
    return error;
}

function dashboardUrlForSession(req) {
    if (req.session?.parent?.id && !req.session?.user?.id) {
        return serviceUrl("parents", "/parent");
    }
    if (isAdminSessionUser(req.session?.user)) {
        return serviceUrl("admin", "/admin");
    }
    if (isTeacherSessionUser(req.session?.user)) {
        return serviceUrl("academy", "/academy");
    }
    return serviceUrl("app", "/main");
}

exports.isLoggedIn = async (req, res, next) => {
    if (req.session?.user) {
        try {
            const access =
                await synchronizeAccountAccess(
                    req.session.user.id
                );
            const account =
                access?.user;

            if (
                !account ||
                !access.allowed ||
                (
                    req.session.user
                        .tokenVersion !==
                        undefined &&
                    Number(
                        req.session.user
                            .tokenVersion
                    ) !==
                        Number(
                            account.tokenVersion
                        )
                )
            ) {
                const state =
                    access?.status ||
                    "inactive";
                return req.session.destroy(
                    () =>
                        res.redirect(loginUrlForRequest(
                            req,
                            `account=${encodeURIComponent(state)}`
                        ))
                );
            }

            Object.assign(
                req.session.user,
                {
                    name: account.name,
                    realName:
                        account.realName ||
                        "",
                    email: account.email,
                    role:
                        account.role ||
                        "student",
                    tokenVersion:
                        Number(
                            account.tokenVersion
                        ) || 0,
                    school:
                        account.school,
                    schoolGrade:
                        account.schoolGrade,
                    curriculumId: account.curriculumId || DEFAULT_CURRICULUM_ID,
                    educationStatus:
                        account.educationStatus ||
                        ([13, 15].includes(Number(account.schoolGrade))
                            ? "graduated"
                            : "enrolled"),
                    university:
                        account.university,
                    preferences:
                        account.preferences,
                }
            );
            req.authenticatedUser =
                account;

            if (
                req.requiredAccountType === "student" &&
                !isAdminSessionUser(account) &&
                !["student", "test"].includes(String(account.role || ""))
            ) {
                return next(studentAccessError());
            }

            let academyMembershipAvailable = false;
            if (["student", "test"].includes(account.role)) {
                const academyPlan =
                    await getActiveAcademyPlan(account._id);
                academyMembershipAvailable = academyPlan.active;
            }
            req.session.user.hasAcademyMembership =
                academyMembershipAvailable;
            res.locals.academyMembershipAvailable =
                academyMembershipAvailable;
            const todayKey =
                getKoreanDateKey();

            if (
                req.session.user
                    .lifecycleDateKey !==
                todayKey
            ) {
                const user =
                    await synchronizeUserLifecycle(
                        req.session.user.id
                    );

                Object.assign(
                    req.session.user,
                    lifecycleSessionView(user)
                );
                req.authenticatedUser =
                    user;
            }

            return next();
        } catch (error) {
            return next(error);
        }
    }

    if (req.method === "GET" && req.session) {
        req.session.returnTo = req.originalUrl;
    }

    return res.redirect(loginUrlForRequest(req));
};

exports.requireStudentAccount = (req, _res, next) => {
    req.requiredAccountType = "student";
    return next();
};

exports.isStudent = (req, _res, next) => {
    if (["student", "test", "admin"].includes(String(req.session?.user?.role || ""))) {
        return next();
    }
    return next(studentAccessError());
};

exports.isLoggedOut = (req, res, next) => {
    if (!req.session?.user && !req.session?.parent?.id) {
        return next();
    }

    return res.redirect(dashboardUrlForSession(req));
};

// ASWebAuthenticationSession은 기존 Safari 로그인 쿠키를 재사용할 수 있다.
// 앱이 시작한 OAuth state가 맞다면 웹 로그인 여부와 무관하게 callback을 끝내
// matths://oauth/google 로 복귀시킨다. 일반 웹 OAuth는 기존 logged-out 계약을
// 그대로 유지한다.
exports.isSocialOAuthCallbackAllowed = (
    req,
    res,
    next
) => {
    if (
        req.session
            ?.socialOAuthState
            ?.context
            ?.mobile === true
    ) {
        return next();
    }

    return exports.isLoggedOut(
        req,
        res,
        next
    );
};

exports.isAdmin = (
    req,
    res,
    next
) => {
    const user =
        req.session?.user;
    const authorized =
        isAdminSessionUser(user);

    if (authorized) {
        return next();
    }

    const error = new Error(
        "운영자만 접근할 수 있습니다."
    );
    error.status = 403;
    error.code = "ADMIN_ACCESS_REQUIRED";
    return next(error);
};

exports.isTeacher = (req, res, next) => {
    if (isAdminSessionUser(req.session?.user)) return next();
    const account = req.authenticatedUser;
    const expiresAt = account?.teacherAccessExpiresAt
        ? new Date(account.teacherAccessExpiresAt)
        : null;
    const accessActive =
        !expiresAt || expiresAt.getTime() > Date.now();
    if (
        isTeacherSessionUser(req.session?.user) &&
        req.session.user.accountType === "academy" &&
        accessActive
    ) {
        return next();
    }

    const error = new Error(
        isTeacherSessionUser(req.session?.user) && !accessActive
            ? "학원 기능 계약이 만료되었습니다. 운영자에게 계약 갱신을 요청해주세요."
            : "학원 전용 로그인으로 인증한 선생님 계정만 접근할 수 있습니다."
    );
    error.status = 403;
    error.code = "TEACHER_ACCESS_REQUIRED";
    return next(error);
};

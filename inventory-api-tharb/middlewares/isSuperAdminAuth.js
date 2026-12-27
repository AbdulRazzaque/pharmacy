const jwt = require("jsonwebtoken");
const User = require("../models/UserModule");

module.exports = isSuperAdminAuth = async (req, res, next) => {
    if (!req.headers.token || req.headers.token === "undefined") {
        return res.status(402).send("Unauthorized Access");
    }

    try {
        const decoded = jwt.verify(req.headers.token, process.env.TOKEN || 'yourSecretKey');
        if (!decoded.userName || !decoded._id) {
            return res.status(402).send("Unauthorized Access");
        }

        const user = await User.findById(decoded._id).select('userName role department').lean();
        if (!user || (user.role || '').toLowerCase() !== 'superadmin') {
            return res.status(403).send("Forbidden: Super Admin access required");
        }

        req.userDetails = { ...decoded, role: user.role };
        req.user = {
            _id: user._id,
            userName: user.userName,
            role: user.role,
            department: user.department
        };
        next();
    } catch (err) {
        return res.status(402).send("Unauthorized Access");
    }
};

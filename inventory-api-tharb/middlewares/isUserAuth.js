const jwt = require("jsonwebtoken");
const User = require('../models/UserModule');

module.exports = isUserAuth = async (req, res, next) => {
    //console.log(req.headers)
    if (!req.headers.token || req.headers.token === "undefined") {
        res.status(402).send("Unauthorized Access")
    } else {
        try {
            let decoded = jwt.verify(req.headers.token, process.env.TOKEN || 'yourSecretKey');
            if (!decoded.userName || !decoded._id) {
                res.status(402).send("Unauthorized Access")
            } else {
                const user = await User.findById(decoded._id).select('userName role department').lean();
                if (!user) {
                    return res.status(402).send("Unauthorized Access");
                }
                // Set both userDetails (legacy) and user (for createdBy)
                req.userDetails = { ...decoded, role: user.role };
                req.user = {
                    _id: user._id,
                    userName: user.userName,
                    role: user.role || 'user',
                    department: user.department
                };
                next();
            }
        } catch {
            res.status(402).send("Unauthorized Access")
        }



    }
}
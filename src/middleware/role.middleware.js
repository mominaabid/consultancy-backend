export default function role(...allowedRoles) {
  return (req, res, next) => {
    const role = req.user?.role;
    const authorized = allowedRoles.includes(role) || (role === "super_admin" && allowedRoles.includes("admin"));
    if (!req.user || !authorized) {
      return res.status(403).json({ message: 'Forbidden. You do not have permission.' });
    }
    next();
  };
}

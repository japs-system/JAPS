const { DataTypes } = require("sequelize");

module.exports = (sequelize) => {
  const Route = sequelize.define(
    "Route",
    {
      id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
      },
      route_type: {
        type: DataTypes.STRING,
        allowNull: false,
        defaultValue: "regular",
      },
      special_type: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      origin: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      destination: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      distance_km: {
        type: DataTypes.DECIMAL(8, 2),
        allowNull: true,
      },
    },
    {
      tableName: "routes",
      timestamps: true,
      underscored: true,
    },
  );

  return Route;
};
